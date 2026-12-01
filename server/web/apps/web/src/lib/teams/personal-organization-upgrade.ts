import type {
  UpgradePersonalOrganizationRequest,
  UpgradePersonalOrganizationResult,
} from '@canopy/protocol/organizations';
import { UpgradePersonalOrganizationRequestSchema } from '@canopy/protocol/organizations';
import { DEFAULT_COWORK_WORKSPACE_NAME } from '@canopy/protocol/ui-labels';
import { trialEndFrom } from '@/lib/billing/catalog';
import { prisma } from '@/lib/prisma';
import { runSerializableWrite } from '@/lib/prisma-serializable';
import { invalidateModelPolicyForUser } from '@/lib/model-policy/model-policy-cache';
import { createOrgCoworkDefinition } from '@/lib/tracked-workspaces/org-cowork-definition';
import { loggerFor } from '@/lib/logger';
import { normalizeName } from './organization-name';
import {
  ensurePersonalOrganization,
  personalOrganizationCreationEnabled,
} from './personal-organization';
import { TeamServiceError } from './team-permissions';

/** Durable marker survives a failed follow-up. Replay retries only invalidation. */
async function completeInvalidation(
  receiptId: number,
  organizationId: number,
): Promise<boolean> {
  try {
    invalidateModelPolicyForUser();
    const { invalidateProhibitedTelemetryScopesForOrganization } =
      await import('@/lib/telemetry/telemetry-service');
    invalidateProhibitedTelemetryScopesForOrganization(organizationId);
    await prisma.organizationPromotion.update({
      where: { id: receiptId },
      data: { invalidationPending: false },
    });
    return true;
  } catch (error) {
    loggerFor('teams/personal-organization-upgrade').warn(
      'promotion_policy_refresh_pending',
      { receiptId, organizationId, error },
    );
    return false;
  }
}

/** Account refresh also replays pending policy invalidations after a lost response. */
export async function retryPersonalOrganizationUpgradeInvalidations(
  userId: number,
): Promise<void> {
  const pending = await prisma.organizationPromotion.findMany({
    where: { userId, invalidationPending: true },
    select: { id: true, organizationId: true },
  });
  await Promise.all(
    pending.map((receipt) =>
      completeInvalidation(receipt.id, receipt.organizationId),
    ),
  );
}

export async function upgradePersonalOrganization(
  user: { id: number },
  input: UpgradePersonalOrganizationRequest,
  opts?: { now?: Date },
): Promise<UpgradePersonalOrganizationResult> {
  const parsed = UpgradePersonalOrganizationRequestSchema.safeParse(input);
  if (!parsed.success)
    throw new TeamServiceError(400, 'Invalid promotion request', {
      code: 'invalid_request',
    });
  const request = parsed.data;
  const name = normalizeName(request.name);
  const now = opts?.now ?? new Date();
  const committed = await runSerializableWrite(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
    const owner = await tx.user.findUnique({
      where: { id: user.id },
      select: { id: true, isAnonymous: true, isServiceAccount: true },
    });
    if (!owner || owner.isAnonymous || owner.isServiceAccount)
      throw new TeamServiceError(404, 'Organization not found', {
        code: 'not_found',
      });
    const org = await tx.organization.findFirst({
      where: {
        externalId: request.organizationId,
        deletedAt: null,
        users: { some: { userId: user.id, role: 'OWNER' } },
      },
      select: {
        id: true,
        externalId: true,
        personalOwnerUserId: true,
        users: { where: { userId: user.id }, select: { role: true } },
      },
    });
    if (!org || org.users[0]?.role !== 'OWNER')
      throw new TeamServiceError(404, 'Organization not found', {
        code: 'not_found',
      });
    const receipt = await tx.organizationPromotion.findUnique({
      where: {
        userId_operationId: {
          userId: user.id,
          operationId: request.operationId,
        },
      },
    });
    if (receipt) {
      if (receipt.organizationId !== org.id || receipt.name !== name)
        throw new TeamServiceError(409, 'Operation payload changed', {
          code: 'operation_conflict',
        });
      return {
        organizationId: org.id,
        receiptId: receipt.id,
        personalOrganizationId: receipt.personalOrganizationExternalId,
        alreadyUpgraded: true,
        invalidationPending: receipt.invalidationPending,
      };
    }
    if (org.personalOwnerUserId !== user.id)
      throw new TeamServiceError(404, 'Organization not found', {
        code: 'not_found',
      });
    if (!(await personalOrganizationCreationEnabled(tx)))
      throw new TeamServiceError(
        409,
        'Personal organization creation is disabled',
        { code: 'creation_disabled' },
      );
    const updated = await tx.organization.updateMany({
      where: { id: org.id, personalOwnerUserId: user.id, deletedAt: null },
      data: {
        personalOwnerUserId: null,
        name,
        trialEndsAt: trialEndFrom(now),
        automaticPersonalProjectConversionExcluded: true,
      },
    });
    if (updated.count !== 1)
      throw new TeamServiceError(409, 'Organization changed', {
        code: 'conflict',
      });
    const defaultChats = await tx.trackedWorkspace.findFirst({
      where: {
        ownerOrganizationId: org.id,
        purpose: 'DEFAULT_CHATS',
        state: { not: 'DELETED' },
      },
      select: { id: true },
    });
    if (!defaultChats)
      await createOrgCoworkDefinition(tx, {
        organizationId: org.id,
        name: DEFAULT_COWORK_WORKSPACE_NAME,
        purpose: 'default-chats',
        createdByUserId: user.id,
        source: 'SEEDED',
        visibility: 'ORGANIZATION',
      });
    const personal = await ensurePersonalOrganization(owner, tx);
    if (!personal)
      throw new TeamServiceError(
        409,
        'Replacement Personal could not be provisioned',
        { code: 'provisioning_failed' },
      );
    const created = await tx.organizationPromotion.create({
      data: {
        userId: user.id,
        organizationId: org.id,
        operationId: request.operationId,
        name,
        personalOrganizationExternalId: personal.externalId,
        invalidationPending: true,
      },
      select: { id: true },
    });
    return {
      organizationId: org.id,
      receiptId: created.id,
      personalOrganizationId: personal.externalId,
      alreadyUpgraded: false,
      invalidationPending: true,
    };
  });
  const refreshed =
    !committed.invalidationPending ||
    (await completeInvalidation(committed.receiptId, committed.organizationId));
  return {
    organizationId: request.organizationId,
    name,
    personalOrganizationId: committed.personalOrganizationId,
    operationId: request.operationId,
    alreadyUpgraded: committed.alreadyUpgraded,
    warnings: refreshed ? [] : ['policy-refresh-pending'],
  };
}
