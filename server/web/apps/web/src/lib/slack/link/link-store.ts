// ---------------------------------------------------------------------------
// The ports Sign in with Slack keeps its state behind (CAN-7606), and the
// pieces of the Postgres adapter its link commit shares: the two advisory
// locks, the connection a commit creates and the host reads. The adapter
// itself is `CHANNEL_SLACK_LINK_STORE` (`channel-tables/links.ts`), over the
// channel tables. The link service only sees these ports, so its golden runs
// over an in-memory store.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../../generated/client';
import { createAgentConnection } from '@/lib/oauth-server/connections';
import type {
  ConnectionPolicy,
  OAuthDb,
  PolicyToolCatalog,
} from '@/lib/oauth-server/contract';
import { listHostedPairingLinks } from '@/lib/mcp-server/remotes/direct/hosted-linkage';
import type {
  CreateSlackLinkAttemptResult,
  NewSlackLinkAttempt,
  SlackLinkAttemptRecord,
} from './attempts';
import {
  SLACK_FIRST_PARTY_CLIENT_ID,
  ensureSlackFirstPartyClient,
} from './first-party-client';

/** One of the account's computers, as Connect Slack needs it. */
export interface SlackLinkComputer {
  readonly agentRemoteIdentityId: number;
  /** `AgentRemoteIdentity.externalId`, as connection policies store it. */
  readonly remoteId: string;
  /**
   * In the account's hosted pairing links: paired for agents, not pending
   * removal, with a pinned host key.
   */
  readonly paired: boolean;
}

export type SlackLinkComputerLookup =
  | { readonly remoteId: string }
  | { readonly agentRemoteIdentityId: number };

/** The Slack identity and computer one link commit writes. */
export interface SlackLinkCommitInput {
  readonly userId: number;
  readonly userExternalId: string;
  readonly appId: string;
  readonly installTeamId: string;
  readonly userTeamId: string;
  readonly slackUserId: string;
  readonly enterpriseId: string | null;
  readonly teamName: string;
  readonly computer: {
    readonly agentRemoteIdentityId: number;
    readonly remoteId: string;
  };
  readonly connection: {
    readonly brand: string;
    readonly resourceUrl: string;
    readonly issuerUrl: string;
    readonly redirectUri: string;
    readonly policy: ConnectionPolicy;
    readonly catalog: PolicyToolCatalog;
  };
  readonly now: Date;
}

/** The writes inside one link transaction. */
export interface SlackLinkTx {
  /** `pg_advisory_xact_lock` on the app + Slack user key. Always taken first. */
  lockSlackUser(
    appId: string,
    userTeamId: string,
    slackUserId: string,
  ): Promise<void>;
  /** `pg_advisory_xact_lock` on the account + install team key. Always second. */
  lockAccountTeam(userId: number, installTeamId: string): Promise<void>;
  readFirstPartyClient(): Promise<{
    readonly id: number;
    readonly isEnabled: boolean;
  } | null>;
  /** Active links holding either unique key of the new link. */
  findActiveLinks(keys: {
    readonly appId: string;
    readonly userTeamId: string;
    readonly slackUserId: string;
    readonly userId: number;
    readonly installTeamId: string;
  }): Promise<readonly { readonly id: number }[]>;
  /** Ends the link as `superseded` and revokes its connection (any owner). */
  supersede(linkId: number, now: Date): Promise<void>;
  /** The "Slack" connection; `ok: false` when the store refuses it. */
  createConnection(input: {
    readonly oauthClientId: number;
    readonly commit: SlackLinkCommitInput;
  }): Promise<
    | { readonly ok: true; readonly id: number; readonly externalId: string }
    | { readonly ok: false; readonly error: string }
  >;
  createLink(input: {
    readonly agentConnectionId: number;
    readonly commit: SlackLinkCommitInput;
  }): Promise<{ readonly externalId: string }>;
}

export interface SlackLinkStore {
  createAttempt(
    attempt: NewSlackLinkAttempt,
    now: Date,
  ): Promise<CreateSlackLinkAttemptResult>;
  findAttempt(stateHash: string): Promise<SlackLinkAttemptRecord | null>;
  consumeAttempt(id: number, now: Date): Promise<boolean>;
  redeemIntent(
    userId: number,
    intent: string,
    now: Date,
  ): Promise<
    | { readonly ok: true; readonly agentRemoteIdentityId: number }
    | { readonly ok: false }
  >;
  /** The account's computer, or `null` when it isn't the account's. */
  findComputer(
    userId: number,
    lookup: SlackLinkComputerLookup,
  ): Promise<SlackLinkComputer | null>;
  isInstallEnabled(teamId: string, appId: string): Promise<boolean>;
  /** Insert-if-missing of the `canopy:slack` client row, outside the link transaction. */
  ensureFirstPartyClient(): Promise<void>;
  transaction<T>(fn: (tx: SlackLinkTx) => Promise<T>): Promise<T>;
}

/** Distinct two-key advisory lock classes, so the keys never collide. */
const LOCK_CLASS_SLACK_USER = 760_601;
const LOCK_CLASS_ACCOUNT_TEAM = 760_602;
/** Shared by every transaction over the link and connection rows. */
export const LINK_TRANSACTION = { maxWait: 5_000, timeout: 15_000 } as const;

/**
 * The link transaction's two advisory locks. Slack's two link rules (one
 * active link per app and Slack user, one per account and install team) have
 * no unique index on `channel_account_links`, so every writer that creates an
 * active Slack link or changes the keys those rules use takes them. A move to
 * another computer changes neither key, so it doesn't.
 */
export async function lockSlackUserKey(
  tx: OAuthDb,
  appId: string,
  userTeamId: string,
  slackUserId: string,
): Promise<void> {
  const key = `${appId}:${userTeamId}:${slackUserId}`;
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_SLACK_USER}::int4, hashtext(${key}))`,
  );
}

export async function lockSlackAccountTeamKey(
  tx: OAuthDb,
  userId: number,
  installTeamId: string,
): Promise<void> {
  const key = `${userId}:${installTeamId}`;
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS_ACCOUNT_TEAM}::int4, hashtext(${key}))`,
  );
}

/** The `canopy:slack` client row, read inside a link transaction. */
export function readSlackFirstPartyClient(
  tx: OAuthDb,
): Promise<{ readonly id: number; readonly isEnabled: boolean } | null> {
  return tx.oAuthClient.findUnique({
    where: { clientId: SLACK_FIRST_PARTY_CLIENT_ID },
    select: { id: true, isEnabled: true },
  });
}

/** The "Slack" connection a link commit creates. */
export async function createSlackLinkConnection(
  tx: OAuthDb,
  oauthClientId: number,
  commit: SlackLinkCommitInput,
): Promise<
  | { readonly ok: true; readonly id: number; readonly externalId: string }
  | { readonly ok: false; readonly error: string }
> {
  const created = await createAgentConnection(tx, {
    userId: commit.userId,
    oauthClientId,
    brand: commit.connection.brand,
    server: 'tasks',
    resourceUrl: commit.connection.resourceUrl,
    issuerUrl: commit.connection.issuerUrl,
    clientName: 'Slack',
    label: null,
    verified: true,
    redirectUri: commit.connection.redirectUri,
    metadataDocumentHost: null,
    policy: commit.connection.policy,
    catalog: commit.connection.catalog,
    audit: {
      userExternalId: commit.userExternalId,
      clientId: SLACK_FIRST_PARTY_CLIENT_ID,
    },
    now: commit.now,
  });
  return created.ok
    ? { ok: true, id: created.value.id, externalId: created.value.externalId }
    : { ok: false, error: created.error };
}

async function loadPrisma(): Promise<typeof import('@/lib/prisma').prisma> {
  const { prisma } = await import('@/lib/prisma');
  return prisma;
}

/** The link store's reads of hosted rows outside the link tables. */
export const SLACK_LINK_HOST_READS: Pick<
  SlackLinkStore,
  'findComputer' | 'isInstallEnabled' | 'ensureFirstPartyClient'
> = {
  findComputer: async (userId, lookup) => {
    const prisma = await loadPrisma();
    const row = await prisma.agentRemoteIdentity.findFirst({
      where:
        'remoteId' in lookup
          ? { userId, externalId: lookup.remoteId }
          : { userId, id: lookup.agentRemoteIdentityId },
      select: { id: true, externalId: true },
    });
    if (!row) return null;
    const links = await listHostedPairingLinks(userId);
    const paired = links.some(
      (link) =>
        link.remoteId === row.externalId &&
        !link.removalPending &&
        link.hostPublicKey !== null,
    );
    return { agentRemoteIdentityId: row.id, remoteId: row.externalId, paired };
  },
  isInstallEnabled: async (teamId, appId) => {
    const prisma = await loadPrisma();
    const row = await prisma.slackBotInstall.findUnique({
      where: { teamId_appId: { teamId, appId } },
      select: { disabledAt: true },
    });
    return row !== null && row.disabledAt === null;
  },
  ensureFirstPartyClient: async () =>
    ensureSlackFirstPartyClient(await loadPrisma()),
};
