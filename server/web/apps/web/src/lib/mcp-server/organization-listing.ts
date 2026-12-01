import { prisma } from '@/lib/prisma';
import { TOOL_ACCESS, type ToolAccess } from '@/lib/oauth-server/contract';
import { readExternalAgentAccess } from '@/lib/oauth-server/organization-inclusions';
import { policyCoversOrganization } from '@/lib/oauth-server/organization-reach';
import { listableTools } from './policy-gate';
import type { ServerAuthorizedToolContext, ToolDefinition } from './types';

/** Tools with no personal lane: the org group except the membership summary. */
export function isOrganizationOnlyTool(
  tool: Pick<ToolDefinition, 'name' | 'group'>,
): boolean {
  return tool.group === 'org' && tool.name !== 'org_list';
}

/** Organization-only tools that also accept the user's Personal organization. */
const PERSONAL_ORGANIZATION_TOOLS: ReadonlySet<string> = new Set(['org_get']);

export type OrganizationListingAccess = {
  /** Tiers at least one covered ordinary organization permits. */
  ordinary: ReadonlySet<ToolAccess>;
  /** Tiers the covered Personal organization permits (no D8 or exclusion). */
  personal: ReadonlySet<ToolAccess>;
};

/** `read` up to the ceiling; only `read` when the owner chose read only. */
function tiersUpTo(ceiling: ToolAccess, readOnly: boolean): ToolAccess[] {
  return TOOL_ACCESS.slice(0, readOnly ? 1 : TOOL_ACCESS.indexOf(ceiling) + 1);
}

/**
 * The access tiers the organizations this connection covers permit: current
 * memberships the policy covers, capped by the per-organization override and,
 * for ordinary organizations, the owner's policy (D8) and the owner
 * exclusion. Listing only; every call still resolves its organization.
 */
export async function organizationListingAccess(
  context: Pick<ServerAuthorizedToolContext, 'user' | 'policy' | 'connection'> &
    Partial<Pick<ServerAuthorizedToolContext, 'db'>>,
): Promise<OrganizationListingAccess> {
  const db = context.db ?? prisma;
  const memberships = await db.organizationUser.findMany({
    where: {
      userId: context.user.id,
      organization: {
        deletedAt: null,
        OR: [
          { personalOwnerUserId: null },
          { personalOwnerUserId: context.user.id },
        ],
      },
    },
    select: {
      organization: {
        select: { id: true, externalId: true, personalOwnerUserId: true },
      },
    },
  });
  const covered = memberships
    .map((membership) => membership.organization)
    .filter(
      (organization) =>
        policyCoversOrganization(context.policy, organization.externalId) !==
        null,
    );
  const ceilingFor = (externalId: string): ToolAccess =>
    context.policy.organizations.overrides.find(
      (entry) => entry.organizationId === externalId,
    )?.access ?? 'destructive';

  const personal = new Set(
    covered
      .filter((organization) => organization.personalOwnerUserId !== null)
      .flatMap((organization) =>
        tiersUpTo(ceilingFor(organization.externalId), false),
      ),
  );
  const ordinary = covered.filter(
    (organization) => organization.personalOwnerUserId === null,
  );
  const permitted = new Set<ToolAccess>();
  if (ordinary.length === 0) return { ordinary: permitted, personal };

  const [excludedRows, externalAgentAccess] = await Promise.all([
    db.agentConnectionOrganizationAccess.findMany({
      where: {
        agentConnectionId: context.connection.id,
        organizationId: { in: ordinary.map((organization) => organization.id) },
        ownerRemovedAt: { not: null },
      },
      select: { organizationId: true },
    }),
    readExternalAgentAccess(
      context.db,
      ordinary.map((organization) => organization.externalId),
    ),
  ]);
  const excluded = new Set(excludedRows.map((row) => row.organizationId));

  for (const organization of ordinary) {
    if (excluded.has(organization.id)) continue;
    const ownerAccess =
      externalAgentAccess.get(organization.externalId) ?? 'allowed';
    if (ownerAccess === 'not_allowed') continue;
    for (const tier of tiersUpTo(
      ceilingFor(organization.externalId),
      ownerAccess === 'read_only',
    )) {
      permitted.add(tier);
    }
  }
  return { ordinary: permitted, personal };
}

/**
 * The tools `tools/list` returns for this call: the policy-gated tools, less
 * organization-only tools whose tier no covered organization permits.
 */
export async function listedTools(
  context: ServerAuthorizedToolContext,
): Promise<ToolDefinition[]> {
  const tools = listableTools(
    context.registry,
    context.policy,
    context.server,
    context.openFeatureGates,
  );
  if (!tools.some(isOrganizationOnlyTool)) return tools;
  const access = await organizationListingAccess(context);
  return tools.filter(
    (tool) =>
      !isOrganizationOnlyTool(tool) ||
      access.ordinary.has(tool.access) ||
      (PERSONAL_ORGANIZATION_TOOLS.has(tool.name) &&
        access.personal.has(tool.access)),
  );
}
