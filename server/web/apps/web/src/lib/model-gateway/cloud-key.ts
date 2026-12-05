import { z } from 'zod';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { isCloudAiGatewayEnabled } from '@/lib/feature-flags/ai-gateway';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { CLEARED_CLOUD_GATEWAY_KEY_FIELDS } from './cloud-key-clear';
import { discoverPublicGateway } from './discovery';
import { parseAiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { requireGatewaySettings } from './service';
import { validateGatewayState } from './validation';

/**
 * Members' own AI gateway keys for cloud chats (CAN-5809). One key per
 * (user, organization), valid only for the gateway URL it was validated
 * against. The key never leaves this module except through
 * `resolveCloudGatewayKey`, for server-side use.
 */
export type CloudGatewayKeyStatus = 'none' | 'saved' | 'rejected' | 'stale_url';

export type CloudGatewayKeyResolution =
  | {
      ok: true;
      apiKey: string;
      baseUrl: string;
      /** Pass to `markCloudGatewayKeyRejected` so a newer key is never marked. */
      keyRevision: string;
    }
  | {
      ok: false;
      reason:
        | 'flag_off'
        | 'user_unavailable'
        | 'not_member'
        | 'gateway_off'
        | 'no_key'
        | 'stale_url'
        | 'decrypt_failed';
    };

function keyAad(userId: number, organizationId: number): string {
  return ['cloud-ai-gateway-key', String(userId), String(organizationId)].join(
    AAD_FIELD_SEPARATOR,
  );
}

/** Membership in a live organization, with its gateway config and the caller's key. */
async function findMembership(
  userId: number,
  organizationId: string,
  client: Pick<Prisma.TransactionClient, 'organizationUser'> = prisma,
) {
  if (!z.uuid().safeParse(organizationId).success) return null;
  const membership = await client.organizationUser.findFirst({
    where: {
      userId,
      organization: { externalId: organizationId, deletedAt: null },
    },
    select: {
      organizationId: true,
      createdAt: true,
      cloudAiGatewayKey: true,
      organization: {
        select: {
          config: {
            select: {
              enforceMemberModelGateway: true,
              modelGatewayBaseUrl: true,
              modelGatewayKind: true,
              modelGatewayModels: true,
            },
          },
        },
      },
    },
  });
  if (!membership) return null;
  const config = membership.organization.config;
  let baseUrl: string | null = null;
  let enabled = false;
  try {
    const state = validateGatewayState({
      enforceMemberModelGateway: config?.enforceMemberModelGateway ?? false,
      modelGatewayBaseUrl: config?.modelGatewayBaseUrl ?? null,
      modelGatewayModels: config?.modelGatewayModels ?? [],
    });
    baseUrl = state.baseUrl;
    enabled = config?.enforceMemberModelGateway === true;
  } catch {
    // Invalid stored config is treated as no gateway.
  }
  return {
    organizationId: membership.organizationId,
    joinedAt: membership.createdAt,
    key: membership.cloudAiGatewayKey,
    baseUrl,
    // The probe reads Bob's model list at a custom Bob URL.
    kind: baseUrl ? parseAiGatewayKind(config?.modelGatewayKind) : null,
    enabled,
  };
}

async function requireMember(userId: number, organizationId: string) {
  await requireGatewaySettings(userId, isCloudAiGatewayEnabled);
  const membership = await findMembership(userId, organizationId);
  if (!membership) throw new TeamServiceError(404, 'Organization not found');
  return membership;
}

/** Row id plus revision: a row recreated after leaving and rejoining never matches. */
const rowRevision = (key: { id: number; revision: number } | null) =>
  key ? `${key.id}:${key.revision}` : null;

/** Everything a save depends on: membership identity, key row identity and revision. */
const saveSnapshot = (membership: {
  joinedAt: Date;
  key: { id: number; revision: number } | null;
}) => `${membership.joinedAt.getTime()}|${rowRevision(membership.key)}`;

function keyStatus(
  membership: NonNullable<Awaited<ReturnType<typeof findMembership>>>,
): CloudGatewayKeyStatus {
  const { key } = membership;
  if (!key?.apiKeyEnc) return 'none';
  if (key.baseUrl !== membership.baseUrl) return 'stale_url';
  return key.lastRejectedAt ? 'rejected' : 'saved';
}

export async function readCloudGatewayKeyStatus(
  user: { id: number },
  organizationId: string,
): Promise<CloudGatewayKeyStatus> {
  return keyStatus(await requireMember(user.id, organizationId));
}

/** Validates the key against the organization's current gateway before storing it. */
export async function saveCloudGatewayKey(
  user: { id: number },
  organizationId: string,
  apiKey: string,
  /** The gateway the key was entered for: never probe another one with it. */
  expectedBaseUrl?: string,
): Promise<CloudGatewayKeyStatus> {
  const membership = await requireMember(user.id, organizationId);
  const snapshot = saveSnapshot(membership);
  if (!membership.enabled || !membership.baseUrl)
    throw new TeamServiceError(409, 'This AI gateway is not turned on.', {
      code: 'gateway_off',
    });
  if (expectedBaseUrl !== undefined && expectedBaseUrl !== membership.baseUrl)
    throw new TeamServiceError(409, 'This AI gateway changed. Try again.', {
      code: 'gateway_changed',
    });
  const probe = await discoverPublicGateway({
    baseUrl: membership.baseUrl,
    apiKey,
    ...(membership.kind ? { kind: membership.kind } : {}),
  });
  if (probe.status === 'unauthorized')
    throw new TeamServiceError(400, 'The AI gateway rejected this key.', {
      code: 'key_rejected',
    });
  if (probe.status !== 'connected')
    throw new TeamServiceError(502, 'The AI gateway could not be reached.', {
      code: 'gateway_unreachable',
    });
  await requireGatewaySettings(user.id, isCloudAiGatewayEnabled);
  const { envelope, keyVersion } = encryptSecret(
    apiKey,
    keyAad(user.id, membership.organizationId),
  );
  const data = {
    apiKeyEnc: envelope,
    keyVersion,
    baseUrl: probe.baseUrl,
    lastRejectedAt: null,
  };
  await prisma.$transaction(async (tx) => {
    // Compare-and-set against both the gateway and the member's key. Membership
    // first serializes saves per member in the same order as the org purge.
    await tx.$queryRaw`SELECT user_id FROM organization_users WHERE organization_id = ${membership.organizationId} AND user_id = ${user.id} FOR NO KEY UPDATE`;
    await tx.$queryRaw`SELECT id FROM organization_configs WHERE organization_id = ${membership.organizationId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM cloud_ai_gateway_keys WHERE organization_id = ${membership.organizationId} AND user_id = ${user.id} FOR UPDATE`;
    const current = await findMembership(user.id, organizationId, tx);
    if (!current) throw new TeamServiceError(404, 'Organization not found');
    if (!current.enabled || current.baseUrl !== probe.baseUrl)
      throw new TeamServiceError(409, 'This AI gateway changed. Try again.', {
        code: 'gateway_changed',
      });
    // A save, removal or membership change that finished during the probe wins.
    if (saveSnapshot(current) !== snapshot)
      throw new TeamServiceError(409, 'Your key changed. Try again.', {
        code: 'key_changed',
      });
    await tx.cloudAiGatewayKey.upsert({
      where: {
        organizationId_userId: {
          organizationId: membership.organizationId,
          userId: user.id,
        },
      },
      create: {
        organizationId: membership.organizationId,
        userId: user.id,
        ...data,
      },
      update: { ...data, revision: { increment: 1 } },
    });
  });
  return 'saved';
}

export async function removeCloudGatewayKey(
  user: { id: number },
  organizationId: string,
): Promise<CloudGatewayKeyStatus> {
  const membership = await requireMember(user.id, organizationId);
  // Clear (or create cleared) rather than delete: the revision must advance even
  // with no key yet, so a save that started before this removal can never store it.
  const cleared = CLEARED_CLOUD_GATEWAY_KEY_FIELDS;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT user_id FROM organization_users WHERE organization_id = ${membership.organizationId} AND user_id = ${user.id} FOR NO KEY UPDATE`;
    await tx.cloudAiGatewayKey.upsert({
      where: {
        organizationId_userId: {
          organizationId: membership.organizationId,
          userId: user.id,
        },
      },
      create: {
        organizationId: membership.organizationId,
        userId: user.id,
        ...cleared,
        revision: 1,
      },
      update: { ...cleared, revision: { increment: 1 } },
    });
  });
  return 'none';
}

/**
 * Server-only: the member's key for their organization's current gateway.
 * Fails closed; every reason means "do not route through the member's gateway".
 * `organizationId` is the organization's external id (Personal included).
 */
export async function resolveCloudGatewayKey(input: {
  userId: number;
  organizationId: string;
}): Promise<CloudGatewayKeyResolution> {
  try {
    await requireGatewaySettings(input.userId, isCloudAiGatewayEnabled);
  } catch (error) {
    if (!(error instanceof TeamServiceError)) throw error;
    return {
      ok: false,
      reason: error.status === 404 ? 'flag_off' : 'user_unavailable',
    };
  }
  const membership = await findMembership(input.userId, input.organizationId);
  if (!membership) return { ok: false, reason: 'not_member' };
  if (!membership.enabled || !membership.baseUrl)
    return { ok: false, reason: 'gateway_off' };
  const { key } = membership;
  if (!key?.apiKeyEnc || !key.keyVersion)
    return { ok: false, reason: 'no_key' };
  if (key.baseUrl !== membership.baseUrl)
    return { ok: false, reason: 'stale_url' };
  try {
    return {
      ok: true,
      apiKey: decryptSecret(
        key.apiKeyEnc,
        key.keyVersion,
        keyAad(input.userId, membership.organizationId),
      ),
      baseUrl: membership.baseUrl,
      keyRevision: `${key.id}:${key.revision}`,
    };
  } catch {
    return { ok: false, reason: 'decrypt_failed' };
  }
}

/** For the proxy on a gateway 401/403. A key saved after `keyRevision` is left alone. */
export async function markCloudGatewayKeyRejected(input: {
  userId: number;
  organizationId: string;
  keyRevision: string;
}): Promise<void> {
  const match = /^(\d+):(\d+)$/.exec(input.keyRevision);
  if (!match || !z.uuid().safeParse(input.organizationId).success) return;
  await prisma.cloudAiGatewayKey.updateMany({
    where: {
      userId: input.userId,
      id: Number(match[1]),
      revision: Number(match[2]),
      membership: { organization: { externalId: input.organizationId } },
    },
    data: { lastRejectedAt: new Date() },
  });
}
