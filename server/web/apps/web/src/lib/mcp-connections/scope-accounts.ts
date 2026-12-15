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

/** The claim a scope holds, as a refused caller is told. */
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
    /** With `scopeChanged`: what holds the scope now, or null for nothing. */
    readonly current: McpScopeHolder | null = null,
  ) {
    super(code);
  }
}

/**
 * Saves the account a person chose for "All projects" of a connector in one
 * scope, and marks the projects they left out, inside the caller's keyed
 * transaction (CAN-7661). The only writer of `mcp_scope_accounts`. It changes
 * a scope only when the claim the caller saw (`expectedClaimId`) is still the
 * stored one: comparing the account instead would let a window that missed
 * the same account's newer claim undo its exclusions. No project's defaults
 * change here.
 *
 * Locks in the order removal and Use here take them: the connection (advisory
 * lock, then its row), the claim, then projects by ascending id.
 */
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
  // Read again by id under the row lock: the account may have been removed,
  // or disconnected (which takes only this lock), since the first read.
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

  // The compare and the write are one statement, so of two claims that saw
  // the same one, the second waits for the first and then matches nothing.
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

/**
 * Ends the claim a scope holds for a connector, inside the caller's keyed
 * transaction (CAN-7661): new projects stop taking its account, and projects
 * that took it keep it. Only while `claimId` is still the stored claim, so a
 * window that missed a newer claim can't end that one. A fill holds the claim
 * row while it works, so this waits for it, or the fill finds no claim.
 */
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

/**
 * Whether a stored claim's account fills projects: turned on and connected.
 * The account list and the Projects editor's read both ask it.
 */
function usableAccount(connection: {
  readonly enabled: boolean;
  readonly status: string;
}): boolean {
  return connection.enabled && connection.status === 'CONNECTED';
}

/**
 * The claims the account list shows (CAN-7661 and CAN-8553), each only for a
 * scope the person is a member of now. `claims` are those whose account is
 * usable and in `listed`, the connections the same list sends: a device fills
 * its projects from exactly these. `storedClaims` are every one, with whether
 * its account is usable: a device's Projects editor names the claim a save
 * replaces from them, as the web read does.
 */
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

/**
 * Marks the named cloud projects as having answered this claim, so no later
 * fill adds the account to them. Archived and trashed ones count, since they
 * can come back; one that was purged, or isn't the person's or this scope's,
 * refuses the whole claim.
 */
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

/**
 * What the Projects editor shows for "All projects" of one connector in one
 * scope (CAN-8553): the scope's stored claim, whatever its account's state,
 * so a new claim names the one it replaces, and whether its account fills;
 * the person's accounts of the connector, as the fill counts them;
 * and their active, permanent projects of the scope with what each recorded
 * and whether it holds a shared chat, by the fill's own condition.
 */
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
    // The accounts the fill counts as still there.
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
