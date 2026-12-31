import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type {
  AiGatewayList,
  aiGatewayCreateFields,
  aiGatewayPatchFields,
} from '@canopy/protocol/model-gateway';
import { nextAiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { MODEL_GATEWAY_CAPABILITY } from '@canopy/protocol/settings/organization';
import { invalidateModelPolicyForUser } from '@/lib/model-policy/model-policy-cache';
import { prisma } from '@/lib/prisma';
import { runSerializableWrite } from '@/lib/prisma-serializable';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import type { Prisma } from '../../../generated/client';
import { clearCloudGatewayKeyRows } from './cloud-key-clear';
import {
  AI_GATEWAYS_INCLUDE,
  aiGatewayList,
  aiGatewayListRevision,
  aiGatewayRevision,
  assertOwnerGatewayRules,
  legacyMirrorColumns,
  ownerGatewaySwitches,
  ownerGateways,
  promoteDefault,
  saveOwnerGatewayRows,
  validateLegacyMirror,
  type GatewayOwnerKind,
  type OwnerGateway,
  type OwnerGatewayColumns,
} from './gateways';
import {
  authorizeGatewayConnection,
  lockPersonalGatewayOwner,
  requireGatewaySettings,
  resolvePersonalGatewayScope,
} from './service';

export type AiGatewayListScope =
  | { kind: 'personal'; expectedOrganizationId: string }
  | { kind: 'organization'; organizationId: string };

type CreateInput = z.output<z.ZodObject<typeof aiGatewayCreateFields>>;
type PatchInput = z.output<z.ZodObject<typeof aiGatewayPatchFields>>;

function listOf(
  kind: GatewayOwnerKind,
  organizationId: string,
  config: OwnerGatewayColumns | null,
): AiGatewayList {
  return aiGatewayList(
    organizationId,
    ownerGateways(kind, config),
    ownerGatewaySwitches(kind, config),
  );
}

export async function listAiGateways(
  user: { id: number },
  scope:
    | { kind: 'personal'; expectedOrganizationId?: string }
    | { kind: 'organization'; organizationId: string },
): Promise<AiGatewayList> {
  if (scope.kind === 'personal') {
    await requireGatewaySettings(user.id);
    const owner = await resolvePersonalGatewayScope(user.id);
    if (
      scope.expectedOrganizationId !== undefined &&
      owner.externalId !== scope.expectedOrganizationId
    )
      throw new TeamServiceError(
        409,
        'Your Personal organization changed. Reload AI gateway settings.',
        { code: 'stale_scope' },
      );
    return listOf('personal', owner.externalId, owner.config);
  }
  await authorizeGatewayConnection(user, scope, 'read');
  const organization = await prisma.organization.findFirst({
    where: { externalId: scope.organizationId, deletedAt: null },
    select: { config: { include: { aiGateways: AI_GATEWAYS_INCLUDE } } },
  });
  return listOf(
    'organization',
    scope.organizationId,
    organization?.config ?? null,
  );
}

export async function readOrganizationAiGateways(
  organizationId: string,
): Promise<AiGatewayList> {
  const organization = await prisma.organization.findFirst({
    where: { externalId: organizationId, deletedAt: null },
    select: { config: { include: { aiGateways: AI_GATEWAYS_INCLUDE } } },
  });
  return listOf('organization', organizationId, organization?.config ?? null);
}

interface LockedOwner {
  readonly kind: GatewayOwnerKind;
  readonly id: number;
  readonly externalId: string;
}

async function lockOwner(
  tx: Prisma.TransactionClient,
  userId: number,
  scope: AiGatewayListScope,
): Promise<LockedOwner> {
  if (scope.kind === 'personal') {
    const owner = await lockPersonalGatewayOwner(
      tx,
      userId,
      scope.expectedOrganizationId,
    );
    return { kind: 'personal', ...owner };
  }
  const { requireMembership } = await import('@/lib/teams/team-service');
  const initial = await requireMembership(userId, scope.organizationId, tx);
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${initial.orgId} FOR UPDATE`;
  await tx.$queryRaw`SELECT user_id FROM organization_users WHERE organization_id = ${initial.orgId} AND user_id = ${userId} FOR UPDATE`;
  const membership = await requireMembership(userId, scope.organizationId, tx);
  if (membership.isPersonal)
    throw new TeamServiceError(404, 'Organization not found');
  if (membership.role !== 'OWNER' && membership.role !== 'ADMIN')
    throw new TeamServiceError(
      403,
      'Only an owner or admin can configure this AI gateway.',
    );
  return {
    kind: 'organization',
    id: membership.orgId,
    externalId: membership.orgExternalId,
  };
}

interface GatewayChange {
  readonly gateways: readonly OwnerGateway[];
  readonly needsEntitlement: boolean;
}

async function writeAiGateways(
  user: { id: number },
  scope: AiGatewayListScope,
  change: (
    gateways: OwnerGateway[],
    context: { listRevision: string; onlyThisGateway: boolean },
  ) => GatewayChange,
): Promise<AiGatewayList> {
  await requireGatewaySettings(user.id);
  const result = await runSerializableWrite(async (tx) => {
    const owner = await lockOwner(tx, user.id, scope);
    const stored = await tx.organizationConfig.findUnique({
      where: { organizationId: owner.id },
      include: { aiGateways: AI_GATEWAYS_INCLUDE },
    });
    const before = ownerGateways(owner.kind, stored, { strict: true });
    const switches = ownerGatewaySwitches(owner.kind, stored);
    const next = change(before, {
      listRevision: aiGatewayListRevision(before, switches),
      onlyThisGateway: switches.onlyThisGateway,
    });
    const gateways = promoteDefault(next.gateways);
    const offered = switches.offeredToMembers === true;
    assertOwnerGatewayRules(owner.kind, gateways, offered);
    if (owner.kind === 'organization' && offered && next.needsEntitlement) {
      const { resolveOrgEntitlements } =
        await import('@/lib/billing/entitlements');
      const entitlements = await resolveOrgEntitlements(owner.externalId);
      if (!entitlements.capabilities.includes(MODEL_GATEWAY_CAPABILITY))
        throw new TeamServiceError(
          403,
          'Your plan does not include an AI gateway.',
        );
    }
    const data = {
      ...legacyMirrorColumns(owner.kind, gateways, offered),
      ...(gateways.length === 0
        ? {
            modelGatewayEnforced: false,
            ...(owner.kind === 'personal'
              ? { useModelGatewayInCloudChats: true }
              : {}),
          }
        : {}),
    } satisfies Prisma.OrganizationConfigUpdateInput;
    validateLegacyMirror(owner.kind, gateways, offered);
    await requireGatewaySettings(user.id);
    await tx.organizationConfig.upsert({
      where: { organizationId: owner.id },
      create: { organizationId: owner.id, ...data },
      update: data,
    });
    const removed = await saveOwnerGatewayRows(
      tx,
      owner.id,
      stored?.aiGateways ?? [],
      gateways,
    );
    await clearCloudGatewayKeyRows(tx, owner.id, removed);
    const saved = await tx.organizationConfig.findUniqueOrThrow({
      where: { organizationId: owner.id },
      include: { aiGateways: AI_GATEWAYS_INCLUDE },
    });
    return listOf(owner.kind, owner.externalId, saved);
  });
  invalidateModelPolicyForUser(scope.kind === 'personal' ? user.id : undefined);
  return result;
}

function gatewayChangeTightens(
  before: OwnerGateway,
  after: OwnerGateway,
  onlyThisGateway: boolean,
): boolean {
  if (!after.enabled) return false;
  if (!before.enabled) return true;
  if (after.baseUrl !== before.baseUrl || after.kind !== before.kind)
    return true;
  if (onlyThisGateway && after.models.length !== before.models.length)
    return true;
  const stored = new Map(
    before.models.map((model) => [model.id, JSON.stringify(model)] as const),
  );
  return after.models.some(
    (model) => stored.get(model.id) !== JSON.stringify(model),
  );
}

function staleList(): TeamServiceError {
  return new TeamServiceError(
    409,
    'AI gateway settings changed. Reload before saving.',
    { code: 'stale_revision' },
  );
}

function findGateway(
  gateways: readonly OwnerGateway[],
  gatewayId: string,
  expectedRevision?: string,
): OwnerGateway {
  const gateway = gateways.find(
    (candidate) => candidate.gatewayId === gatewayId,
  );
  if (gateway === undefined)
    throw new TeamServiceError(404, 'AI gateway not found.', {
      code: 'gateway_not_found',
    });
  if (
    expectedRevision !== undefined &&
    aiGatewayRevision(gateway) !== expectedRevision
  )
    throw staleList();
  return gateway;
}

export function createAiGateway(
  user: { id: number },
  scope: AiGatewayListScope,
  expectedListRevision: string,
  input: CreateInput,
): Promise<AiGatewayList> {
  return writeAiGateways(user, scope, (gateways, { listRevision }) => {
    if (listRevision !== expectedListRevision) throw staleList();
    return {
      gateways: [
        ...gateways,
        {
          gatewayId: randomUUID(),
          displayName: input.displayName ?? null,
          baseUrl: input.baseUrl,
          kind: nextAiGatewayKind(input, null, null, input.baseUrl),
          models: input.models,
          enabled: input.enabled ?? true,
        },
      ],
      needsEntitlement: true,
    };
  });
}

export function updateAiGateway(
  user: { id: number },
  scope: AiGatewayListScope,
  gatewayId: string,
  expectedRevision: string,
  patch: PatchInput,
): Promise<AiGatewayList> {
  return writeAiGateways(user, scope, (gateways, { onlyThisGateway }) => {
    const current = findGateway(gateways, gatewayId, expectedRevision);
    const baseUrl = patch.baseUrl ?? current.baseUrl;
    const updated: OwnerGateway = {
      gatewayId,
      displayName:
        patch.displayName === undefined
          ? current.displayName
          : patch.displayName,
      baseUrl,
      kind: nextAiGatewayKind(patch, current.baseUrl, current.kind, baseUrl),
      models: patch.models ?? current.models,
      enabled: patch.enabled ?? current.enabled,
    };
    return {
      gateways: gateways.map((gateway) =>
        gateway.gatewayId === gatewayId ? updated : gateway,
      ),
      needsEntitlement: gatewayChangeTightens(
        current,
        updated,
        onlyThisGateway,
      ),
    };
  });
}

export function removeAiGateway(
  user: { id: number },
  scope: AiGatewayListScope,
  gatewayId: string,
  expectedRevision: string,
): Promise<AiGatewayList> {
  return writeAiGateways(user, scope, (gateways) => {
    findGateway(gateways, gatewayId, expectedRevision);
    return {
      gateways: gateways.filter((gateway) => gateway.gatewayId !== gatewayId),
      needsEntitlement: false,
    };
  });
}

export function makeDefaultAiGateway(
  user: { id: number },
  scope: AiGatewayListScope,
  gatewayId: string,
  expectedListRevision: string,
): Promise<AiGatewayList> {
  return writeAiGateways(user, scope, (gateways, { listRevision }) => {
    if (listRevision !== expectedListRevision) throw staleList();
    const gateway = findGateway(gateways, gatewayId);
    if (!gateway.enabled && gateways.some((candidate) => candidate.enabled))
      throw new TeamServiceError(
        409,
        'Turn this AI gateway on before making it the default.',
        { code: 'gateway_off' },
      );
    return {
      gateways: [
        gateway,
        ...gateways.filter((candidate) => candidate.gatewayId !== gatewayId),
      ],
      needsEntitlement: gateways[0]?.gatewayId !== gatewayId,
    };
  });
}
