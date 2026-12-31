import 'server-only';
import {
  excludeFromMcpScopeClaim,
  McpScopeFillSchema,
  type McpScopeClaim,
} from '@canopy/protocol/canopy-core';
import type {
  McpAccountClaimScopeParams,
  McpAccountReleaseScopeParams,
  McpAccountScopeProjectsResult,
} from '@canopy/protocol/canopy-core/core/integration/mcp-scope-claims';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type { Prisma } from '../../../generated/client';
import { liveOrganizationMembershipId } from '@/lib/cloud/cloud-service';
import { prisma } from '@/lib/prisma';
import { lockPersonalConnection } from './connection-lock';
import { HOLDS_SHARED_CHAT } from './scope-fill';

export interface McpScopeHolder {
  readonly connectionId: string;
  readonly claimId: string;
}

export class McpScopeClaimError extends Error {
  constructor(
    readonly code:
      | 'notFound'
      | 'accountUnusable'
      | 'scopeUnavailable'
      | 'projectNotInScope'
      | 'scopeChanged',
    readonly current: McpScopeHolder | null = null,
  ) {
    super(code);
  }
}

export async function claimMcpScopeAccount(
  tx: Prisma.TransactionClient,
  userId: number,
  input: Omit<McpAccountClaimScopeParams, '_meta'>,
): Promise<{
  readonly connectionId: string;
  readonly scopeKey: string;
  readonly claimId: string;
}> {
  const { connectionId, scopeKey, claimId, expectedClaimId } = input;
  const found = await tx.mcpConnection.findFirst({
    where: {
      userId,
      externalId: connectionId,
      ownerType: 'USER',
      kind: { not: 'DESKTOP' },
    },
    select: { id: true, serverKey: true, configId: true },
  });
  if (found === null) throw new McpScopeClaimError('notFound');
  const { serverKey } = found;
  await lockPersonalConnection(tx, {
    userId,
    serverKey,
    configId: found.configId,
  });
  const [account] = await tx.$queryRaw<{ usable: boolean }[]>`
    SELECT enabled AND status = 'CONNECTED' AS usable
    FROM mcp_connections WHERE id = ${found.id} FOR UPDATE`;
  if (account === undefined) throw new McpScopeClaimError('notFound');
  if (!account.usable) throw new McpScopeClaimError('accountUnusable');

  const context = parseWorkspaceContext(scopeKey);
  const organizationId =
    context?.kind === 'organization'
      ? await liveOrganizationMembershipId(tx, userId, {
          externalId: context.organizationId,
        })
      : null;
  if (context?.kind !== 'personal' && organizationId === null)
    throw new McpScopeClaimError('scopeUnavailable');

  const scope = { userId, serverKey, scopeKey };
  const { count } =
    expectedClaimId === null
      ? await tx.mcpScopeAccount.createMany({
          data: { ...scope, connectionId: found.id, claimId },
          skipDuplicates: true,
        })
      : await tx.mcpScopeAccount.updateMany({
          where: { ...scope, claimId: expectedClaimId },
          data: { connectionId: found.id, claimId },
        });
  if (count === 0) throw await scopeChanged(tx, scope);
  await excludeProjects(tx, userId, organizationId, serverKey, input);
  return { connectionId, scopeKey, claimId };
}

async function scopeChanged(
  tx: Prisma.TransactionClient,
  scope: { userId: number; serverKey: string; scopeKey: string },
): Promise<McpScopeClaimError> {
  const current = await tx.mcpScopeAccount.findUnique({
    where: { userId_serverKey_scopeKey: scope },
    select: { claimId: true, connection: { select: { externalId: true } } },
  });
  return new McpScopeClaimError(
    'scopeChanged',
    current && {
      connectionId: current.connection.externalId,
      claimId: current.claimId,
    },
  );
}

export async function releaseMcpScopeAccount(
  tx: Prisma.TransactionClient,
  userId: number,
  input: Omit<McpAccountReleaseScopeParams, '_meta'>,
): Promise<{ serverKey: string; scopeKey: string; claimId: string }> {
  const { serverKey, scopeKey, claimId } = input;
  const scope = { userId, serverKey, scopeKey };
  const { count } = await tx.mcpScopeAccount.deleteMany({
    where: { ...scope, claimId },
  });
  if (count === 0) throw await scopeChanged(tx, scope);
  return { serverKey, scopeKey, claimId };
}

function usableAccount(connection: {
  readonly enabled: boolean;
  readonly status: string;
}): boolean {
  return connection.enabled && connection.status === 'CONNECTED';
}

export async function listMcpScopeClaims(
  userId: number,
  listed: readonly { readonly id: string }[],
): Promise<{
  readonly claims: McpScopeClaim[];
  readonly storedClaims: (McpScopeClaim & { readonly usable: boolean })[];
}> {
  const rows = await prisma.mcpScopeAccount.findMany({
    where: { userId },
    select: {
      claimId: true,
      scopeKey: true,
      serverKey: true,
      connection: {
        select: {
          externalId: true,
          configId: true,
          enabled: true,
          status: true,
        },
      },
    },
    orderBy: { id: 'asc' },
  });
  const listedIds = new Set(listed.map(({ id }) => id));
  const members = new Map<string, boolean>();
  const claims: McpScopeClaim[] = [];
  const storedClaims: (McpScopeClaim & { readonly usable: boolean })[] = [];
  for (const { connection, ...claim } of rows) {
    const context = parseWorkspaceContext(claim.scopeKey);
    let member = members.get(claim.scopeKey);
    if (member === undefined) {
      member =
        context?.kind === 'personal' ||
        (context?.kind === 'organization' &&
          (await liveOrganizationMembershipId(prisma, userId, {
            externalId: context.organizationId,
          })) !== null);
      members.set(claim.scopeKey, member);
    }
    if (!member) continue;
    const stored = {
      ...claim,
      connectionId: connection.externalId,
      configId: connection.configId,
    };
    const usable = usableAccount(connection);
    storedClaims.push({ ...stored, usable });
    if (usable && listedIds.has(stored.connectionId)) claims.push(stored);
  }
  return { claims, storedClaims };
}

async function excludeProjects(
  tx: Prisma.TransactionClient,
  userId: number,
  organizationId: number | null,
  serverKey: string,
  claim: Pick<
    McpAccountClaimScopeParams,
    'claimId' | 'scopeKey' | 'excludedProjectIds'
  >,
): Promise<void> {
  const projectIds = [...new Set(claim.excludedProjectIds)];
  if (projectIds.length === 0) return;
  const projects = await tx.$queryRaw<
    { id: number; fills: Record<string, unknown> | null }[]
  >`
    SELECT w.id, w.mcp_scope_fills AS fills
    FROM cloud_workspaces w
    JOIN cloud_accounts a ON a.id = w.account_id
    WHERE a.user_id = ${userId}
      AND w.external_id = ANY(${projectIds}::uuid[])
      AND w.purged_at IS NULL
      AND w.owner_organization_id IS NOT DISTINCT FROM ${organizationId}::int
    ORDER BY w.id
    FOR UPDATE OF w`;
  if (projects.length !== projectIds.length)
    throw new McpScopeClaimError('projectNotInScope');
  const marked = projects.map(({ id, fills }) => ({
    id,
    fills: excludeFromMcpScopeClaim(fills ?? {}, serverKey, claim),
  }));
  await tx.$executeRaw`
    UPDATE cloud_workspaces w SET mcp_scope_fills = marked.fills
    FROM jsonb_to_recordset(${JSON.stringify(marked)}::jsonb)
      AS marked(id int, fills jsonb)
    WHERE w.id = marked.id`;
}

export async function readMcpScopeProjects(
  userId: number,
  input: { readonly serverKey: string; readonly scopeKey: string },
): Promise<McpAccountScopeProjectsResult> {
  const { serverKey, scopeKey } = input;
  const context = parseWorkspaceContext(scopeKey);
  const organizationId =
    context?.kind === 'organization'
      ? await liveOrganizationMembershipId(prisma, userId, {
          externalId: context.organizationId,
        })
      : null;
  if (context?.kind !== 'personal' && organizationId === null)
    throw new McpScopeClaimError('scopeUnavailable');
  const [claim, connections, projects] = await Promise.all([
    prisma.mcpScopeAccount.findUnique({
      where: { userId_serverKey_scopeKey: { userId, serverKey, scopeKey } },
      select: {
        claimId: true,
        connection: {
          select: {
            externalId: true,
            configId: true,
            enabled: true,
            status: true,
          },
        },
      },
    }),
    prisma.mcpConnection.findMany({
      where: { userId, serverKey, ownerType: 'USER' },
      select: { externalId: true },
    }),
    prisma.$queryRaw<
      { projectId: string; storedFill: unknown; sharedChat: boolean }[]
    >`
      SELECT w.external_id::text AS "projectId",
             w.mcp_scope_fills -> ${serverKey} AS "storedFill",
             ${HOLDS_SHARED_CHAT} AS "sharedChat"
      FROM cloud_workspaces w
      JOIN cloud_accounts a ON a.id = w.account_id
      WHERE a.user_id = ${userId}
        AND w.owner_organization_id IS NOT DISTINCT FROM ${organizationId}::int
        AND w.archived_at IS NULL AND w.purged_at IS NULL AND NOT w.temporary
      ORDER BY w.id`,
  ]);
  return {
    claim:
      claim === null
        ? null
        : {
            claimId: claim.claimId,
            scopeKey,
            serverKey,
            connectionId: claim.connection.externalId,
            configId: claim.connection.configId,
            usable: usableAccount(claim.connection),
          },
    liveConnectionIds: connections.map(({ externalId }) => externalId),
    projects: projects.map((project) => ({
      projectId: project.projectId,
      storedFill: McpScopeFillSchema.safeParse(project.storedFill).data ?? null,
      sharedChat: project.sharedChat,
    })),
  };
}
