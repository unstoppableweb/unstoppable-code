import { validateGatewayState, gatewayRevision } from './validation';
export {
  parseGatewayModels,
  validateGatewayState,
  gatewayRevision,
} from './validation';
import {
  personalAiGatewayUpdateSchema,
  type PersonalAiGatewayConfig,
  type PersonalAiGatewayUpdate,
} from '@canopy/protocol/model-gateway';
import {
  nextAiGatewayKind,
  parseAiGatewayKind,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { prisma } from '@/lib/prisma';
import { runSerializableWrite } from '@/lib/prisma-serializable';
import { clearCloudGatewayKeyRows } from './cloud-key-clear';
import { isAiGatewaySettingsEnabled } from '@/lib/feature-flags/ai-gateway';
import { isAiGatewaySettingsAvailable } from './settings-availability';
import type { Prisma } from '../../../generated/client';

type PersonalGatewayColumns = {
  modelGatewayBaseUrl: string | null;
  modelGatewayKind: string | null;
  modelGatewayModels: unknown;
  modelGatewayDisplayName: string | null;
  enforceMemberModelGateway: boolean;
  modelGatewayEnforced: boolean;
  modelGatewayPromptCachePassthrough: boolean;
  useModelGatewayInCloudChats: boolean;
};

export function personalGatewayConfig(
  organizationId: string,
  config: PersonalGatewayColumns | null,
): PersonalAiGatewayConfig | null {
  if (config === null) return null;
  const parsed = validateGatewayState({
    ...config,
    modelGatewayModels: config.modelGatewayModels ?? [],
  });
  const value = {
    organizationId,
    displayName: parsed.displayName,
    baseUrl: parsed.baseUrl,
    models: parsed.models,
    enabled: config.enforceMemberModelGateway,
    onlyThisGateway: config.modelGatewayEnforced,
    promptCachePassthrough: config.modelGatewayPromptCachePassthrough,
  };
  // The cloud choice joins the revision only when it is off, and the kind
  // only when set, so revisions issued before either existed stay valid.
  const kind = personalGatewayKind(config);
  const revision = gatewayRevision({
    ...value,
    ...(personalGatewayUseInCloudChats(config)
      ? {}
      : { useInCloudChats: false }),
    ...(kind ? { kind } : {}),
  });
  return { ...value, revision };
}

/**
 * The Personal gateway's saved kind. Responses carry it beside `gateway`:
 * shipped desktops parse `gateway` strictly. A kind without a URL is none.
 */
export function personalGatewayKind(
  config: Pick<
    PersonalGatewayColumns,
    'modelGatewayBaseUrl' | 'modelGatewayKind'
  > | null,
): AiGatewayKind | null {
  if (!config?.modelGatewayBaseUrl) return null;
  return parseAiGatewayKind(config.modelGatewayKind);
}

/** Whether cloud chats use the Personal gateway: only-mode applies everywhere. */
export function personalGatewayUseInCloudChats(
  config: Pick<
    PersonalGatewayColumns,
    'modelGatewayEnforced' | 'useModelGatewayInCloudChats'
  > | null,
): boolean {
  return (
    config === null ||
    config.modelGatewayEnforced ||
    config.useModelGatewayInCloudChats
  );
}

export async function resolvePersonalGatewayScope(
  userId: number,
  client = prisma,
) {
  const organization = await client.organization.findUnique({
    where: { personalOwnerUserId: userId },
    select: {
      id: true,
      externalId: true,
      deletedAt: true,
      users: { where: { userId, role: 'OWNER' }, select: { userId: true } },
      config: true,
    },
  });
  if (
    !organization ||
    organization.deletedAt !== null ||
    organization.users.length !== 1
  ) {
    throw new TeamServiceError(404, 'Personal organization is unavailable.');
  }
  return organization;
}

export interface PersonalAiGatewayRead {
  gateway: PersonalAiGatewayConfig | null;
  useInCloudChats: boolean;
  gatewayKind: AiGatewayKind | null;
}

/** Reads never create either a Personal organization or a config row. */
export async function readPersonalAiGateway(user: {
  id: number;
}): Promise<PersonalAiGatewayRead> {
  await requireGatewaySettings(user.id, isAiGatewaySettingsAvailable);
  const scope = await resolvePersonalGatewayScope(user.id);
  return {
    gateway: personalGatewayConfig(scope.externalId, scope.config),
    useInCloudChats: personalGatewayUseInCloudChats(scope.config),
    gatewayKind: personalGatewayKind(scope.config),
  };
}

/** Locks in lifecycle order (user, organization), matching promotion. */
export async function updatePersonalAiGateway(
  user: { id: number },
  raw: PersonalAiGatewayUpdate,
): Promise<PersonalAiGatewayRead & { gateway: PersonalAiGatewayConfig }> {
  await requireGatewaySettings(user.id, isAiGatewaySettingsAvailable);
  const input = personalAiGatewayUpdateSchema.safeParse(raw);
  if (!input.success)
    throw new TeamServiceError(400, 'AI gateway update is invalid.');
  return runSerializableWrite(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
    const actor = await tx.user.findUnique({
      where: { id: user.id },
      select: { status: true, isAnonymous: true, isServiceAccount: true },
    });
    if (
      !actor ||
      actor.status !== 'ACTIVE' ||
      actor.isAnonymous ||
      actor.isServiceAccount
    )
      throw new TeamServiceError(403, 'AI gateway setup is unavailable.');
    const scope = await tx.organization.findUnique({
      where: { personalOwnerUserId: user.id },
      select: { id: true, externalId: true, deletedAt: true },
    });
    if (
      !scope ||
      scope.deletedAt !== null ||
      scope.externalId !== input.data.expectedOrganizationId
    ) {
      throw new TeamServiceError(
        409,
        'Your Personal organization changed. Reload AI gateway settings.',
        { code: 'stale_scope' },
      );
    }
    await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${scope.id} FOR UPDATE`;
    const owner = await tx.organizationUser.findUnique({
      where: {
        organizationId_userId: { organizationId: scope.id, userId: user.id },
      },
      select: { role: true },
    });
    if (owner?.role !== 'OWNER')
      throw new TeamServiceError(403, 'You cannot update this AI gateway.');
    const stored = await tx.organizationConfig.findUnique({
      where: { organizationId: scope.id },
    });
    const current = personalGatewayConfig(scope.externalId, stored);
    if ((current?.revision ?? 'absent') !== input.data.expectedRevision) {
      throw new TeamServiceError(
        409,
        'AI gateway settings changed. Reload before saving.',
        { code: 'stale_revision' },
      );
    }
    const patch = input.data;
    const onlyThisGateway =
      patch.onlyThisGateway ?? current?.onlyThisGateway ?? false;
    // "Use only my AI gateway" applies everywhere, so it keeps cloud chats on.
    if (onlyThisGateway && patch.useInCloudChats === false)
      throw new TeamServiceError(
        400,
        'Use only my AI gateway applies to cloud chats too.',
      );
    const baseUrl =
      patch.baseUrl === undefined ? (current?.baseUrl ?? null) : patch.baseUrl;
    const next = {
      modelGatewayKind: nextAiGatewayKind(
        patch,
        current?.baseUrl ?? null,
        personalGatewayKind(stored),
        baseUrl,
      ),
      enforceMemberModelGateway: patch.enabled ?? current?.enabled ?? false,
      modelGatewayBaseUrl: baseUrl,
      modelGatewayDisplayName:
        patch.displayName === undefined
          ? (current?.displayName ?? null)
          : patch.displayName,
      modelGatewayModels: patch.models ?? current?.models ?? [],
      modelGatewayEnforced: onlyThisGateway,
      modelGatewayPromptCachePassthrough:
        patch.promptCachePassthrough ?? current?.promptCachePassthrough ?? true,
      // A removed gateway starts again on every surface when set up.
      useModelGatewayInCloudChats:
        onlyThisGateway ||
        baseUrl === null ||
        (patch.useInCloudChats ?? stored?.useModelGatewayInCloudChats ?? true),
    };
    validateGatewayState(next);
    // JSON conversion is structural: no assertion of unvalidated provider data.
    const data = {
      ...next,
      modelGatewayModels: next.modelGatewayModels.map((model) => ({
        ...model,
      })),
    } satisfies Prisma.OrganizationConfigUpdateInput;
    await requireGatewaySettings(user.id, isAiGatewaySettingsAvailable);
    const saved = await tx.organizationConfig.upsert({
      where: { organizationId: scope.id },
      create: { organizationId: scope.id, ...data },
      update: data,
    });
    // Removing the gateway also removes its cloud chats key, in this write.
    if (
      next.modelGatewayBaseUrl === null &&
      (stored?.modelGatewayBaseUrl ?? null) !== null
    )
      await clearCloudGatewayKeyRows(tx, scope.id);
    const gateway = personalGatewayConfig(scope.externalId, saved);
    if (!gateway) throw new Error('Gateway configuration was not saved');
    return {
      gateway,
      useInCloudChats: personalGatewayUseInCloudChats(saved),
      gatewayKind: personalGatewayKind(saved),
    };
  });
}

/** Authoritative hosted gate. Projection and runtime reads deliberately bypass it. */
export async function requireGatewaySettings(
  userId: number,
  isEnabled = isAiGatewaySettingsEnabled,
): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      externalId: true,
      isAnonymous: true,
      isServiceAccount: true,
      status: true,
    },
  });
  if (
    !user ||
    user.isAnonymous ||
    user.isServiceAccount ||
    user.status !== 'ACTIVE'
  )
    throw new TeamServiceError(403, 'AI gateway setup is unavailable.');
  if (!(await isEnabled(user)))
    throw new TeamServiceError(404, 'AI gateway setup is unavailable.');
}

export async function authorizeGatewayConnection(
  user: { id: number },
  scope:
    | { kind: 'personal'; expectedOrganizationId: string }
    | { kind: 'organization'; organizationId: string },
  intent: 'read' | 'connect' | 'update' = 'connect',
): Promise<string> {
  await requireGatewaySettings(
    user.id,
    scope.kind === 'personal'
      ? isAiGatewaySettingsAvailable
      : isAiGatewaySettingsEnabled,
  );
  if (scope.kind === 'personal') {
    const current = await resolvePersonalGatewayScope(user.id);
    if (current.externalId !== scope.expectedOrganizationId)
      throw new TeamServiceError(
        409,
        'Your Personal organization changed. Reload AI gateway settings.',
        { code: 'stale_scope' },
      );
    return current.externalId;
  }
  const { requireMembership } = await import('@/lib/teams/team-service');
  const membership = await requireMembership(user.id, scope.organizationId);
  if (membership.isPersonal)
    throw new TeamServiceError(404, 'Organization not found');
  if (membership.role !== 'OWNER' && membership.role !== 'ADMIN')
    throw new TeamServiceError(
      403,
      'Only an owner or admin can configure this AI gateway.',
    );
  if (intent === 'read' || intent === 'update') return scope.organizationId;
  const { resolveOrgEntitlements } = await import('@/lib/billing/entitlements');
  const entitlements = await resolveOrgEntitlements(scope.organizationId);
  if (!entitlements.capabilities.includes('custom_model_gateway'))
    throw new TeamServiceError(
      403,
      'Your plan does not include an AI gateway.',
    );
  return scope.organizationId;
}
