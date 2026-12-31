import 'server-only';
import { decideScopeAccountFill } from '@canopy/protocol/canopy-core';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { Prisma } from '../../../generated/client';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import { CloudWorkspaceDefaultsConflictError } from '@/lib/cloud/cloud-errors';
import {
  CLOUD_SELECTIONS_TRANSACTION_OPTIONS,
  keepChatMcpServerChoices,
  liveOrganizationMembershipId,
  mcpAccountBrandUsable,
  storedPluginSelections,
  toStorablePluginSelections,
  writeWorkspacePluginDefaults,
} from '@/lib/cloud/cloud-service';
import { lockCloudWorkspace } from '@/lib/cloud/cloud-workspace-lock';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { lockPersonalConnection } from './connection-lock';

const log = loggerFor('mcp-connections/scope-fill');

export interface McpScopeFillCounts {
  readonly filled: number;
  readonly kept: number;
  readonly skipped: number;
  readonly failed: number;
}

interface FillTarget {
  readonly claimRowId: number;
  readonly claimId: string;
  readonly scopeKey: string;
  readonly userId: number;
  readonly serverKey: string;
  readonly connectionRowId: number;
  readonly connectionId: string;
  readonly configId: string;
  readonly curated: boolean;
  readonly brandKey: string | null;
  readonly projectRowId: number;
  readonly projectId: string;
  readonly organizationId: number | null;
  readonly defaults: Prisma.JsonValue;
  readonly fills: Prisma.JsonObject | null;
}

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

export const HOLDS_SHARED_CHAT = Prisma.sql`EXISTS (
  SELECT 1 FROM cloud_chats chat
  JOIN shared_containers share ON share.cloud_chat_id = chat.id
  WHERE chat.workspace_id = w.id AND chat.purged_at IS NULL AND (
    EXISTS (SELECT 1 FROM shared_container_grants WHERE container_id = share.id)
    OR EXISTS (SELECT 1 FROM shared_container_links WHERE container_id = share.id)
    OR EXISTS (SELECT 1 FROM shared_container_pending_invites WHERE container_id = share.id)
    OR EXISTS (SELECT 1 FROM shared_container_dismissals WHERE container_id = share.id)))`;

function readTargets(
  db: Prisma.TransactionClient,
  where: Prisma.Sql,
): Promise<FillTarget[]> {
  return db.$queryRaw<FillTarget[]>`
    SELECT s.id AS "claimRowId", s.claim_id::text AS "claimId",
           s.scope_key AS "scopeKey", s.user_id AS "userId",
           s.server_key AS "serverKey", c.id AS "connectionRowId",
           c.external_id::text AS "connectionId", c.config_id AS "configId",
           c.kind = 'CURATED' AS "curated", b.key AS "brandKey",
           w.id AS "projectRowId", w.external_id::text AS "projectId",
           w.owner_organization_id AS "organizationId",
           w.default_plugin_selections AS "defaults",
           w.mcp_scope_fills AS "fills"
    FROM mcp_scope_accounts s
    JOIN mcp_connections c ON c.id = s.connection_id
    LEFT JOIN brands b ON b.id = c.brand_id
    JOIN cloud_accounts a ON a.user_id = s.user_id
    JOIN cloud_workspaces w ON w.account_id = a.id
    LEFT JOIN organizations o ON o.id = w.owner_organization_id
    WHERE c.enabled AND c.status = 'CONNECTED'
      AND s.scope_key = COALESCE('org:' || o.external_id, 'personal')
      AND w.archived_at IS NULL AND w.purged_at IS NULL AND NOT w.temporary
      AND NOT ${HOLDS_SHARED_CHAT}
      AND ${where}`;
}

async function fillProject(
  target: FillTarget,
): Promise<'filled' | 'kept' | 'skipped'> {
  const { userId, serverKey, configId } = target;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`;
    await lockPersonalConnection(tx, { userId, serverKey, configId });
    await tx.$queryRaw`SELECT id FROM mcp_connections WHERE id = ${target.connectionRowId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM mcp_scope_accounts WHERE id = ${target.claimRowId} FOR SHARE`;
    await lockCloudWorkspace(tx, target.projectRowId);
    const [current] = await readTargets(
      tx,
      Prisma.sql`s.id = ${target.claimRowId} AND s.claim_id = ${target.claimId}::uuid AND w.id = ${target.projectRowId}`,
    );
    if (
      current === undefined ||
      (current.organizationId !== null &&
        (await liveOrganizationMembershipId(tx, userId, {
          id: current.organizationId,
        })) === null)
    )
      return 'skipped';
    const accounts = await tx.mcpConnection.findMany({
      where: { userId, serverKey, ownerType: 'USER' },
      select: { externalId: true },
    });
    const previous = storedPluginSelections(
      current.projectId,
      current.defaults,
    );
    const decision = decideScopeAccountFill(
      {
        refs:
          previous === null && current.defaults !== null
            ? null
            : (previous?.mcpServerRefs ?? []),
        storedFill: current.fills?.[serverKey],
      },
      current,
      new Set(accounts.map(({ externalId }) => externalId)),
    );
    if (decision.kind === 'none') return 'skipped';
    const next =
      decision.kind === 'keep'
        ? previous
        : {
            ...(previous ?? EMPTY_SELECTIONS),
            mcpServerRefs: [...decision.refs],
          };
    if (
      next !== null &&
      !parsePluginSelectionsInput(toStorablePluginSelections(next)).ok
    )
      return 'skipped';
    if (decision.kind === 'fill' && next !== null)
      await keepChatMcpServerChoices(
        tx,
        current.projectRowId,
        serverKey,
        previous,
        next,
      );
    await writeWorkspacePluginDefaults(tx, current.projectRowId, {
      combineBarrier: true,
      next: () => next,
      data: {
        mcpScopeFills: { ...current.fills, [serverKey]: decision.fill },
      },
    });
    return decision.kind === 'fill' ? 'filled' : 'kept';
  }, CLOUD_SELECTIONS_TRANSACTION_OPTIONS);
}

function isBusy(error: unknown): boolean {
  return (
    error instanceof CloudWorkspaceDefaultsConflictError ||
    (error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-combining')
  );
}

export async function fillMcpScopeProjects(claim?: {
  readonly userId: number;
  readonly claimId: string;
}): Promise<McpScopeFillCounts> {
  const counts = { filled: 0, kept: 0, skipped: 0, failed: 0 };
  const deadline = Date.now() + (claim === undefined ? 30_000 : 5_000);
  const usable = new Map<number, boolean>();
  const failed = (error: unknown): void => {
    counts.failed += 1;
    log.error('Filling an All projects account failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  };
  try {
    const targets = await readTargets(
      prisma,
      Prisma.sql`(w.mcp_scope_fills -> s.server_key ->> 'claimId' = s.claim_id::text
          AND w.mcp_scope_fills -> s.server_key ->> 'scopeKey' = s.scope_key) IS NOT TRUE
        ${claim === undefined ? Prisma.empty : Prisma.sql`AND s.user_id = ${claim.userId} AND s.claim_id = ${claim.claimId}::uuid`}
        ORDER BY random() LIMIT ${claim === undefined ? 200 : 50}`,
    );
    for (const target of targets) {
      if (Date.now() > deadline) break;
      try {
        let brandUsable = usable.get(target.connectionRowId);
        if (brandUsable === undefined) {
          brandUsable =
            !target.curated ||
            (target.brandKey !== null &&
              (await mcpAccountBrandUsable(
                target.userId,
                { serverId: target.serverKey, configId: target.configId },
                target.brandKey,
              )));
          usable.set(target.connectionRowId, brandUsable);
        }
        counts[brandUsable ? await fillProject(target) : 'skipped'] += 1;
      } catch (error) {
        if (isBusy(error)) counts.skipped += 1;
        else failed(error);
      }
    }
  } catch (error) {
    failed(error);
  }
  return counts;
}
