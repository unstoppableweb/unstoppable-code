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
import { requireGatewaySettings } from './service';
import { validateGatewayState } from './validation';
import {
  DEFAULT_AI_GATEWAY_INCLUDE,
  gatewayActive,
  ownerGateways,
  type OwnerGateway,
} from './gateways';

export type CloudGatewayKeyStatus = 'none' | 'saved' | 'rejected' | 'stale_url';

export type CloudGatewayKeyResolution =
  | {
      ok: true;
      apiKey: string;
      baseUrl: string;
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

const GATEWAY_BOUND_VERSION_SUFFIX = ':g';

function keyAad(
  userId: number,
  organizationId: number,
  gatewayId: string | null,
): string {
  return [
    'cloud-ai-gateway-key',
    String(userId),
    String(organizationId),
    ...(gatewayId === null ? [] : [gatewayId]),
  ].join(AAD_FIELD_SEPARATOR);
}

function storedKeyVersion(keyVersion: string): {
  masterKeyVersion: string;
  gatewayBound: boolean;
} {
  return keyVersion.endsWith(GATEWAY_BOUND_VERSION_SUFFIX)
    ? {
        masterKeyVersion: keyVersion.slice(
          0,
          -GATEWAY_BOUND_VERSION_SUFFIX.length,
        ),
        gatewayBound: true,
      }
    : { masterKeyVersion: keyVersion, gatewayBound: false };
}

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
      cloudAiGatewayKeys: true,
      organization: {
        select: {
          personalOwnerUserId: true,
          config: {
            select: {
              externalId: true,
              enforceMemberModelGateway: true,
              modelGatewayDisplayName: true,
              modelGatewayBaseUrl: true,
              modelGatewayKind: true,
              modelGatewayModels: true,
              modelGatewayEnforced: true,
              aiGateways: DEFAULT_AI_GATEWAY_INCLUDE,
            },
          },
        },
      },
    },
  });
  if (!membership) return null;
  const ownerKind =
    membership.organization.personalOwnerUserId === null
      ? 'organization'
      : 'personal';
  const config = membership.organization.config;
  let gateway: OwnerGateway | null = null;
  try {
    validateGatewayState({
      enforceMemberModelGateway: config?.enforceMemberModelGateway ?? false,
      modelGatewayBaseUrl: config?.modelGatewayBaseUrl ?? null,
      modelGatewayModels: config?.modelGatewayModels ?? [],
    });
    gateway = ownerGateways(ownerKind, config)[0] ?? null;
  } catch {
    gateway = null;
  }
  const gatewayId = gateway?.gatewayId ?? null;
  return {
    organizationId: membership.organizationId,
    joinedAt: membership.createdAt,
    gatewayId,
    key:
      gatewayId === null
        ? null
        : (membership.cloudAiGatewayKeys.find(
            (key) => key.gatewayId === gatewayId,
          ) ?? null),
    baseUrl: gateway?.baseUrl ?? null,
    kind: gateway?.kind ?? null,
    enabled:
      gateway !== null &&
      gatewayActive(
        ownerKind,
        gateway,
        config?.enforceMemberModelGateway === true,
      ),
  };
}

async function requireMember(userId: number, organizationId: string) {
  await requireGatewaySettings(userId, isCloudAiGatewayEnabled);
  const membership = await findMembership(userId, organizationId);
  if (!membership) throw new TeamServiceError(404, 'Organization not found');
  return membership;
}

const rowRevision = (key: { id: number; revision: number } | null) =>
  key ? `${key.id}:${key.revision}` : null;

const saveSnapshot = (membership: {
  joinedAt: Date;
  gatewayId: string | null;
  key: { id: number; revision: number } | null;
}) =>
  `${membership.joinedAt.getTime()}|${membership.gatewayId}|${rowRevision(membership.key)}`;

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
): Promise<{ status: CloudGatewayKeyStatus; gatewayId: string | null }> {
  const membership = await requireMember(user.id, organizationId);
  return { status: keyStatus(membership), gatewayId: membership.gatewayId };
}

export async function saveCloudGatewayKey(
  user: { id: number },
  organizationId: string,
  apiKey: string,
  expectedBaseUrl?: string,
  expectedGatewayId?: string,
): Promise<CloudGatewayKeyStatus> {
  const membership = await requireMember(user.id, organizationId);
  const snapshot = saveSnapshot(membership);
  const { gatewayId } = membership;
  if (!membership.enabled || !membership.baseUrl || gatewayId === null)
    throw new TeamServiceError(409, 'This AI gateway is not turned on.', {
      code: 'gateway_off',
    });
  if (
    (expectedBaseUrl !== undefined && expectedBaseUrl !== membership.baseUrl) ||
    (expectedGatewayId !== undefined && expectedGatewayId !== gatewayId)
  )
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
    keyAad(user.id, membership.organizationId, gatewayId),
  );
  const data = {
    apiKeyEnc: envelope,
    keyVersion: `${keyVersion}${GATEWAY_BOUND_VERSION_SUFFIX}`,
    baseUrl: probe.baseUrl,
    lastRejectedAt: null,
  };
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT user_id FROM organization_users WHERE organization_id = ${membership.organizationId} AND user_id = ${user.id} FOR NO KEY UPDATE`;
    await tx.$queryRaw`SELECT id FROM organization_configs WHERE organization_id = ${membership.organizationId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM cloud_ai_gateway_keys WHERE organization_id = ${membership.organizationId} AND user_id = ${user.id} FOR UPDATE`;
    const current = await findMembership(user.id, organizationId, tx);
    if (!current) throw new TeamServiceError(404, 'Organization not found');
    if (
      !current.enabled ||
      current.gatewayId !== gatewayId ||
      current.baseUrl !== probe.baseUrl
    )
      throw new TeamServiceError(409, 'This AI gateway changed. Try again.', {
        code: 'gateway_changed',
      });
    if (saveSnapshot(current) !== snapshot)
      throw new TeamServiceError(409, 'Your key changed. Try again.', {
        code: 'key_changed',
      });
    await tx.cloudAiGatewayKey.upsert({
      where: {
        organizationId_userId_gatewayId: {
          organizationId: membership.organizationId,
          userId: user.id,
          gatewayId,
        },
      },
      create: {
        organizationId: membership.organizationId,
        userId: user.id,
        gatewayId,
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
  const { gatewayId } = membership;
  const cleared = CLEARED_CLOUD_GATEWAY_KEY_FIELDS;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT user_id FROM organization_users WHERE organization_id = ${membership.organizationId} AND user_id = ${user.id} FOR NO KEY UPDATE`;
    await tx.cloudAiGatewayKey.updateMany({
      where: {
        organizationId: membership.organizationId,
        userId: user.id,
        apiKeyEnc: { not: null },
        ...(gatewayId === null ? {} : { gatewayId: { not: gatewayId } }),
      },
      data: { ...cleared, revision: { increment: 1 } },
    });
    if (gatewayId === null) return;
    await tx.cloudAiGatewayKey.upsert({
      where: {
        organizationId_userId_gatewayId: {
          organizationId: membership.organizationId,
          userId: user.id,
          gatewayId,
        },
      },
      create: {
        organizationId: membership.organizationId,
        userId: user.id,
        gatewayId,
        ...cleared,
        revision: 1,
      },
      update: { ...cleared, revision: { increment: 1 } },
    });
  });
  return 'none';
}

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
  const { masterKeyVersion, gatewayBound } = storedKeyVersion(key.keyVersion);
  try {
    return {
      ok: true,
      apiKey: decryptSecret(
        key.apiKeyEnc,
        masterKeyVersion,
        keyAad(
          input.userId,
          membership.organizationId,
          gatewayBound ? key.gatewayId : null,
        ),
      ),
      baseUrl: membership.baseUrl,
      keyRevision: `${key.id}:${key.revision}`,
    };
  } catch {
    return { ok: false, reason: 'decrypt_failed' };
  }
}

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
