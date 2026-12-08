// ---------------------------------------------------------------------------
// Personal webhook tokens (CAN-9006): create, list and revoke in settings,
// and the checks a token passes before a message it sends is recorded or
// sent on.
//
// The token is the link. It binds one account to one computer paired for
// agents, so the webhook has no `channel_account_links` row and no agent
// connection: Revoke is its off switch, and the flag is the global one. A
// message's `realm` on the channel tables is the token's external id, so a
// revoked or deleted token stops the next dispatch and reply too.
//
// Every check reads live and refuses on any miss, in this order:
//   1. the token exists and isn't revoked (`not_linked`);
//   2. the webhook flag is on for the token's account (`not_enabled`);
//   3. an active, personal account (`account_inactive`);
//   4. the computer belongs to the token's account (`connection_invalid`);
//   5. the computer is still paired for agents (`desktop_unpaired`).
// ---------------------------------------------------------------------------

import 'server-only';
import { randomUUID } from 'node:crypto';
import {
  WEBHOOK_TOKENS_PER_ACCOUNT_MAX,
  type AccountWebhookTokenCreateResult,
  type AccountWebhookTokens,
  type WebhookToken,
  type WebhookTokenComputer,
} from '@canopy/protocol/settings/account-webhook-tokens';
import type { Prisma } from '../../../../generated/client';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { listHostedComputers } from '@/lib/external-agents/computers';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isWebhookOrchestratorRequestsEnabledFor } from '@/lib/feature-flags/webhook-orchestrator-requests';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { prisma } from '@/lib/prisma';
import { CHANNEL_UNNAMED_COMPUTER } from '../core/contract';
import {
  CHANNEL_PRESENCE_TIMEOUT_MS,
  type ChannelLinkTarget,
  type ChannelPresenceRead,
} from '../core/link-evaluation';
import {
  deriveWebhookCallbackKey,
  hashWebhookToken,
  isWebhookTokenShape,
  mintWebhookToken,
} from './token-secrets';

/** Everything the checks read, loaded with a token in one query. */
export const WEBHOOK_TOKEN_EVALUATION_SELECT = {
  id: true,
  externalId: true,
  userId: true,
  revokedAt: true,
  user: {
    select: {
      id: true,
      externalId: true,
      email: true,
      name: true,
      role: true,
      status: true,
      isAnonymous: true,
      isServiceAccount: true,
      // personal-org-memberships: authorization -- the webhook gate targets flags with the same membership projection API authentication uses.
      organizationUsers: {
        orderBy: { organizationId: 'asc' },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        include: {
          organizationTeam: {
            select: { id: true, organizationId: true, externalId: true },
          },
        },
      },
    },
  },
  agentRemoteIdentity: {
    select: {
      externalId: true,
      userId: true,
      relayDeviceId: true,
      hostedPairedAt: true,
      hostedRemovalRequestedAt: true,
      hostedDeviceName: true,
      hostedHostPublicKey: true,
    },
  },
} satisfies Prisma.ChannelWebhookTokenSelect;

export type WebhookTokenForEvaluation = Prisma.ChannelWebhookTokenGetPayload<{
  select: typeof WEBHOOK_TOKEN_EVALUATION_SELECT;
}>;

/** Why a token can't carry a message right now. */
export type WebhookTokenRefusal = Extract<
  ChannelLinkTarget,
  { ok: false }
>['reason'];

export type WebhookTokenEvaluation =
  | {
      readonly ok: true;
      readonly desktop: {
        readonly remoteId: string;
        readonly relayDeviceId: string;
        readonly storedName: string | null;
      };
    }
  | { readonly ok: false; readonly reason: WebhookTokenRefusal };

export interface WebhookTokenDeps {
  readonly isGateOnFor: (
    user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
  ) => Promise<boolean>;
}

export const DEFAULT_WEBHOOK_TOKEN_DEPS: WebhookTokenDeps = {
  isGateOnFor: isWebhookOrchestratorRequestsEnabledFor,
};

function flagUserOf(
  user: WebhookTokenForEvaluation['user'],
): BrowserFeatureFlagUser & { readonly isAnonymous: boolean } {
  return {
    id: user.id,
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
    isAnonymous: user.isAnonymous,
    ...projectUserOrganizationContext(user),
  };
}

/** The live checks over one loaded token, without presence. */
export async function evaluateWebhookToken(
  token: WebhookTokenForEvaluation | null,
  deps: WebhookTokenDeps = DEFAULT_WEBHOOK_TOKEN_DEPS,
): Promise<WebhookTokenEvaluation> {
  if (token === null || token.revokedAt !== null)
    return { ok: false, reason: 'not_linked' };
  const { user, agentRemoteIdentity: identity } = token;
  if (!(await deps.isGateOnFor(flagUserOf(user))))
    return { ok: false, reason: 'not_enabled' };
  if (user.status !== 'ACTIVE' || user.isAnonymous || user.isServiceAccount)
    return { ok: false, reason: 'account_inactive' };
  if (identity.userId !== token.userId)
    return { ok: false, reason: 'connection_invalid' };
  if (
    identity.hostedPairedAt === null ||
    identity.hostedRemovalRequestedAt !== null ||
    identity.relayDeviceId === null ||
    identity.hostedHostPublicKey === null
  )
    return { ok: false, reason: 'desktop_unpaired' };
  return {
    ok: true,
    desktop: {
      remoteId: identity.externalId,
      relayDeviceId: identity.relayDeviceId,
      storedName: identity.hostedDeviceName,
    },
  };
}

/** The token a bearer value names, by its hash; null for any other value. */
export async function loadWebhookTokenByBearer(
  bearer: string,
): Promise<WebhookTokenForEvaluation | null> {
  if (!isWebhookTokenShape(bearer)) return null;
  // A workflow token is never a message token: it reads as unknown here.
  return prisma.channelWebhookToken.findUnique({
    where: { tokenHash: hashWebhookToken(bearer), purpose: 'message' },
    select: WEBHOOK_TOKEN_EVALUATION_SELECT,
  });
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The token a channel row's realm names (its external id), or null. */
export async function loadWebhookTokenByRealm(
  realm: string,
): Promise<WebhookTokenForEvaluation | null> {
  if (!UUID_PATTERN.test(realm)) return null;
  return prisma.channelWebhookToken.findUnique({
    where: { externalId: realm, purpose: 'message' },
    select: WEBHOOK_TOKEN_EVALUATION_SELECT,
  });
}

/**
 * Resolves a channel row's token to its computer for the dispatch and reply
 * workers. The token is the link and stands in for the connection: its id
 * is the row's link id and its external id the connection's.
 */
export async function resolveWebhookTarget(
  token: WebhookTokenForEvaluation | null,
  options: {
    readonly deps?: WebhookTokenDeps;
    readonly readPresence: ChannelPresenceRead;
  },
): Promise<ChannelLinkTarget> {
  const evaluation = await evaluateWebhookToken(token, options.deps);
  if (!evaluation.ok || token === null) {
    const reason = evaluation.ok ? 'not_linked' : evaluation.reason;
    return reason === 'connection_paused'
      ? { ok: false, reason: 'not_linked' }
      : { ok: false, reason };
  }
  const peers = await options
    .readPresence(token.userId, CHANNEL_PRESENCE_TIMEOUT_MS)
    .catch(() => []);
  const peer = peers.find(
    (candidate) => candidate.deviceId === evaluation.desktop.relayDeviceId,
  );
  return {
    ok: true,
    userId: token.userId,
    linkId: token.id,
    connection: { id: token.id, externalId: token.externalId },
    desktop: {
      remoteId: evaluation.desktop.remoteId,
      relayDeviceId: evaluation.desktop.relayDeviceId,
      name:
        peer?.name ?? evaluation.desktop.storedName ?? CHANNEL_UNNAMED_COMPUTER,
      online: peer !== undefined,
    },
  };
}

/** The computers online now, from the relay. Never rejects. */
export async function readWebhookPresence(
  userId: number,
  timeoutMs: number,
): Promise<readonly { readonly deviceId: string; readonly name: string }[]> {
  try {
    const { readComputerPresence } =
      await import('@/lib/mcp-server/remotes/direct/presence');
    return await readComputerPresence(userId, { timeoutMs });
  } catch {
    return [];
  }
}

/** Stamps a token's last use. A failure only loses the stamp. */
export async function markWebhookTokenUsed(
  tokenId: number,
  now: Date,
): Promise<void> {
  await prisma.channelWebhookToken.updateMany({
    where: { id: tokenId, revokedAt: null },
    data: { lastUsedAt: now },
  });
}

// ---------------------------------------------------------------------------
// The callback key
// ---------------------------------------------------------------------------

function callbackKeyAad(tokenExternalId: string): string {
  return ['channel-webhook-callback-key', tokenExternalId].join(
    AAD_FIELD_SEPARATOR,
  );
}

/** A new token's callback signing key, sealed to its external id. */
export function sealWebhookCallbackKey(
  tokenExternalId: string,
  keyHex: string,
): { readonly enc: string; readonly keyVersion: string } {
  const sealed = encryptSecret(keyHex, callbackKeyAad(tokenExternalId));
  return { enc: sealed.envelope, keyVersion: sealed.keyVersion };
}

/** A token's callback signing key, decrypted in memory, hex. */
export function readWebhookCallbackKey(token: {
  readonly externalId: string;
  readonly callbackKeyEnc: string;
  readonly callbackKeyVersion: string;
}): string {
  return decryptSecret(
    token.callbackKeyEnc,
    token.callbackKeyVersion,
    callbackKeyAad(token.externalId),
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** The account's computers paired for agents, with their presence. */
export async function pairedWebhookComputers(
  userId: number,
): Promise<readonly WebhookTokenComputer[]> {
  const admissionUser = await loadHostedAdmissionUser(userId);
  if (admissionUser === null) return [];
  const list = await listHostedComputers(
    admissionUser,
    getHostedRemoteRuntime(),
  );
  return list.computers.flatMap((computer) =>
    computer.agents === 'connected' && computer.remoteId !== null
      ? [
          {
            remoteId: computer.remoteId,
            name: computer.name,
            online: computer.online,
            deviceId: computer.deviceId,
          },
        ]
      : [],
  );
}

const TOKEN_LIST_SELECT = {
  externalId: true,
  name: true,
  lastUsedAt: true,
  createdAt: true,
  agentRemoteIdentity: {
    select: { externalId: true, hostedDeviceName: true, relayDeviceId: true },
  },
} satisfies Prisma.ChannelWebhookTokenSelect;

type TokenListRow = Prisma.ChannelWebhookTokenGetPayload<{
  select: typeof TOKEN_LIST_SELECT;
}>;

function tokenView(
  row: TokenListRow,
  computers: readonly WebhookTokenComputer[],
): WebhookToken {
  const identity = row.agentRemoteIdentity;
  const listed = computers.find(
    (computer) => computer.remoteId === identity.externalId,
  );
  return {
    tokenId: row.externalId,
    name: row.name,
    computer: listed ?? {
      remoteId: identity.externalId,
      name: identity.hostedDeviceName ?? CHANNEL_UNNAMED_COMPUTER,
      online: false,
      deviceId: identity.relayDeviceId,
    },
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** `account.webhook.tokens.read`: active tokens, newest first. */
export async function readAccountWebhookTokens(
  userId: number,
): Promise<AccountWebhookTokens> {
  const [computers, rows] = await Promise.all([
    pairedWebhookComputers(userId),
    prisma.channelWebhookToken.findMany({
      // Workflow tokens are listed under their binding, not here.
      where: { userId, revokedAt: null, purpose: 'message' },
      orderBy: { createdAt: 'desc' },
      select: TOKEN_LIST_SELECT,
    }),
  ]);
  return {
    tokens: rows.map((row) => tokenView(row, computers)),
    computers: [...computers],
  };
}

/**
 * `account.webhook.tokens.create`: a token for one of the person's computers
 * paired for agents. The value is returned once and only its hash is kept.
 */
export async function createAccountWebhookToken(
  userId: number,
  input: { readonly name: string; readonly remoteId: string },
): Promise<AccountWebhookTokenCreateResult> {
  if (!UUID_PATTERN.test(input.remoteId))
    return { ok: false, reason: 'computer_not_paired' };
  const identity = await prisma.agentRemoteIdentity.findFirst({
    where: {
      userId,
      externalId: input.remoteId,
      hostedPairedAt: { not: null },
      hostedRemovalRequestedAt: null,
      relayDeviceId: { not: null },
      hostedHostPublicKey: { not: null },
    },
    select: { id: true },
  });
  if (identity === null) return { ok: false, reason: 'computer_not_paired' };
  const secret = mintWebhookToken();
  const externalId = randomUUID();
  const callbackKey = encryptSecret(
    deriveWebhookCallbackKey(secret),
    callbackKeyAad(externalId),
  );
  const created = await prisma.$transaction(async (tx) => {
    // One create at a time per account, so two can't pass the cap together.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`channel-webhook-tokens:${userId}`}, 0))`;
    const active = await tx.channelWebhookToken.count({
      where: { userId, revokedAt: null, purpose: 'message' },
    });
    if (active >= WEBHOOK_TOKENS_PER_ACCOUNT_MAX) return null;
    return tx.channelWebhookToken.create({
      data: {
        externalId,
        userId,
        agentRemoteIdentityId: identity.id,
        name: input.name.trim(),
        tokenHash: hashWebhookToken(secret),
        callbackKeyEnc: callbackKey.envelope,
        callbackKeyVersion: callbackKey.keyVersion,
      },
      select: TOKEN_LIST_SELECT,
    });
  });
  if (created === null) return { ok: false, reason: 'too_many_tokens' };
  const computers = await pairedWebhookComputers(userId).catch(() => []);
  return { ok: true, token: tokenView(created, computers), secret };
}

/**
 * `account.webhook.tokens.revoke`: stops the caller's own active token at
 * once. Answers false when there is no such active token. Deliberately not
 * filtered by `purpose`: this is also how a workflow token is revoked.
 */
export async function revokeAccountWebhookToken(
  userId: number,
  tokenId: string,
  now: Date = new Date(),
): Promise<boolean> {
  if (!UUID_PATTERN.test(tokenId)) return false;
  const revoked = await prisma.channelWebhookToken.updateMany({
    where: { userId, externalId: tokenId, revokedAt: null },
    data: { revokedAt: now },
  });
  return revoked.count === 1;
}
