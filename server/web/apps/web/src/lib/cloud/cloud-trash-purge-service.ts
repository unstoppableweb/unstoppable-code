import { reconcileCloudSessionProvisioning } from './cloud-provisioning-service';
import { parseCloudProvisioningClaim } from './cloud-provisioning-claim';
import {
  CLOUD_TRASH_PURGE_LEASE_MS,
  settleAbsentWorktreeChatClaims,
  WORKTREE_PURGE_QUIET_WINDOW_MS,
} from './cloud-worktree-purge-store';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { getCoreFacade, CoreApiError } from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import { syncChatUsage } from './cloud-billing';
import {
  expireCloudWorktree,
  lockCloudWorkspace,
  transitionChatLifecycleLocked,
  transitionWorkspaceLifecycleLocked,
} from './cloud-lifecycle-service';
import {
  advanceWorktreePurge,
  createDefaultCloudWorktreePurgeDependencies,
  deferWorktreePurge,
  type CloudWorktreePurgeDependencies,
  type WorktreePurgeClaim,
} from './cloud-worktree-purge';

const log = loggerFor('cloud-trash-purge');
export interface CloudTrashExpiryCursor {
  readonly chats?: { readonly expiresAt: Date; readonly id: number };
  readonly workspaces?: { readonly expiresAt: Date; readonly id: number };
  /** REG-3022 C4: repository worktrees whose own retention expired. */
  readonly worktrees?: { readonly expiresAt: Date; readonly id: number };
}
function boundedLimit(limit: number | undefined): number {
  return Math.max(
    1,
    Math.min(100, Number.isFinite(limit) ? Math.floor(limit ?? 25) : 25),
  );
}
type ExpiryKey = { readonly expiresAt: Date; readonly id: number };

/** One kind's share of an expiry batch. */
interface ExpiryPass {
  readonly purged: number;
  readonly hasMore: boolean;
  /** Rows taken from the budget. */
  readonly selected: number;
  readonly cursor: ExpiryKey | undefined;
}

/** The keyset condition shared by every kind (they all key on these). */
interface DueAfter {
  OR?: [
    { expiresAt: { gt: Date; lte: Date } },
    { expiresAt: Date; id: { gt: number } },
  ];
}

/** Rows due after the keyset position `after`, up to `now`. */
function dueAfter(after: ExpiryKey | undefined, now: Date): DueAfter {
  return after
    ? {
        OR: [
          { expiresAt: { gt: after.expiresAt, lte: now } },
          { expiresAt: after.expiresAt, id: { gt: after.id } },
        ],
      }
    : {};
}

/** Runs each selected row's guarded tombstone; a failure is logged and skipped. */
async function expireSelected<
  T extends { readonly id: number; readonly expiresAt: Date | null },
>(
  rows: readonly T[],
  budget: number,
  after: ExpiryKey | undefined,
  expire: (row: T) => Promise<boolean>,
  failed: (row: T, error: unknown) => void,
): Promise<ExpiryPass> {
  let purged = 0;
  let cursor = after;
  const selected = rows.slice(0, budget);
  for (const candidate of selected) {
    if (candidate.expiresAt === null) continue;
    cursor = { expiresAt: candidate.expiresAt, id: candidate.id };
    try {
      if (await expire(candidate)) purged += 1;
    } catch (error) {
      failed(candidate, error);
    }
  }
  return {
    purged,
    hasMore: rows.length > budget,
    selected: selected.length,
    cursor,
  };
}

const DUE_ROW = { archivedAt: { not: null }, purgedAt: null } as const;

async function expireDueChats(
  now: Date,
  budget: number,
  after: ExpiryKey | undefined,
): Promise<ExpiryPass> {
  const rows = await prisma.cloudChat.findMany({
    where: {
      ...DUE_ROW,
      expiresAt: { lte: now },
      taskChatExternalId: null,
      ...dueAfter(after, now),
    },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    take: budget + 1,
  });
  return expireSelected(
    rows,
    budget,
    after,
    (candidate) =>
      prisma.$transaction(async (tx): Promise<boolean> => {
        await lockCloudWorkspace(tx, candidate.workspaceId);
        const row = await tx.cloudChat.findUnique({
          where: { id: candidate.id },
        });
        const workspace = await tx.cloudWorkspace.findUnique({
          where: { id: candidate.workspaceId },
          include: { account: true },
        });
        if (
          !row ||
          !workspace ||
          row.archivedAt === null ||
          row.purgedAt !== null ||
          row.expiresAt === null ||
          row.expiresAt > now ||
          row.taskChatExternalId !== null
        )
          return false;
        return transitionChatLifecycleLocked(tx, row, workspace, 'purged', now);
      }),
    (candidate, error) =>
      log.warn('cloud trash expiry failed', {
        chatExternalId: candidate.externalId,
        error,
      }),
  );
}

/**
 * The keyset pass over repository worktrees whose own retention expired
 * (REG-3022 C4). The selection is unlocked; each tombstone is the guarded
 * `expireCloudWorktree` (C1), which re-checks under the project and worktree
 * locks that the row is still retained, due and at the lifecycle revision
 * selected here before it sets `purgedAt`, so a restore committed since
 * wins. It never takes a job lease (a retained row has none to give).
 */
async function expireDueWorktrees(
  now: Date,
  budget: number,
  after: ExpiryKey | undefined,
): Promise<ExpiryPass> {
  const rows = await prisma.cloudWorktree.findMany({
    where: { ...DUE_ROW, expiresAt: { lte: now }, ...dueAfter(after, now) },
    select: {
      id: true,
      externalId: true,
      cloudWorkspaceId: true,
      lifecycleRevision: true,
      expiresAt: true,
    },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    take: budget + 1,
  });
  return expireSelected(
    rows,
    budget,
    after,
    (candidate) => expireCloudWorktree(candidate, now),
    (candidate, error) =>
      log.warn('cloud worktree trash expiry failed', {
        worktreeExternalId: candidate.externalId,
        error,
      }),
  );
}

async function expireDueWorkspaces(
  now: Date,
  budget: number,
  after: ExpiryKey | undefined,
): Promise<ExpiryPass> {
  const rows = await prisma.cloudWorkspace.findMany({
    where: {
      ...DUE_ROW,
      expiresAt: { lte: now },
      installedFromTemplateClaimToken: null,
      ...dueAfter(after, now),
    },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    take: budget + 1,
  });
  return expireSelected(
    rows,
    budget,
    after,
    (candidate) =>
      prisma.$transaction(async (tx): Promise<boolean> => {
        await lockCloudWorkspace(tx, candidate.id);
        const row = await tx.cloudWorkspace.findUnique({
          where: { id: candidate.id },
          include: { account: true },
        });
        if (
          !row ||
          row.archivedAt === null ||
          row.purgedAt !== null ||
          row.expiresAt === null ||
          row.expiresAt > now ||
          row.installedFromTemplateClaimToken !== null
        )
          return false;
        return transitionWorkspaceLifecycleLocked(tx, row, 'purged', now);
      }),
    (candidate, error) =>
      log.warn('cloud workspace trash expiry failed', {
        workspaceExternalId: candidate.externalId,
        error,
      }),
  );
}

/**
 * One expiry batch: chats, then repository worktrees, then projects, each
 * from its own keyset cursor; each kind gets its share of what the kinds
 * before it left unused.
 */
export async function purgeExpiredCloudItems(
  input: { now?: Date; limit?: number; cursor?: CloudTrashExpiryCursor } = {},
): Promise<{
  purged: number;
  hasMore: boolean;
  cursor: CloudTrashExpiryCursor;
}> {
  const now = input.now ?? new Date();
  const cursor: { -readonly [K in keyof CloudTrashExpiryCursor]: ExpiryKey } = {
    ...input.cursor,
  };
  let remaining = boundedLimit(input.limit);
  let purged = 0;
  let hasMore = false;
  const kinds = [
    ['chats', expireDueChats, 3],
    ['worktrees', expireDueWorktrees, 2],
    ['workspaces', expireDueWorkspaces, 1],
  ] as const;
  for (const [key, expire, share] of kinds) {
    const pass = await expire(now, Math.ceil(remaining / share), cursor[key]);
    if (pass.cursor !== undefined) cursor[key] = pass.cursor;
    purged += pass.purged;
    hasMore ||= pass.hasMore;
    remaining -= pass.selected;
  }
  return { purged, hasMore, cursor };
}

type ResourceKind = 'chat' | 'history' | 'worktree' | 'workspace';
interface ClaimRow {
  readonly id: number;
  readonly coreIdentity: string | null;
  readonly attempts: number;
  readonly deleteRequestedAt: Date | null;
}
interface PurgeClaim extends ClaimRow {
  readonly kind: ResourceKind;
  readonly lease: Date;
}
interface PurgeScope {
  readonly userId?: number;
  readonly targetExternalId?: string;
}
/** SQL fragments contain only fixed identifiers; all scope values stay parameters. */
function claimQuery(
  kind: ResourceKind,
  now: Date,
  scope: PurgeScope,
): {
  table: Prisma.Sql;
  joins: Prisma.Sql;
  predicate: Prisma.Sql;
  identity: Prisma.Sql;
} {
  const table = Prisma.raw(
    {
      chat: 'cloud_chats',
      history: 'cloud_chat_core_sessions',
      worktree: 'cloud_worktrees',
      workspace: 'cloud_workspaces',
    }[kind],
  );
  // A chat's or history row's worktree (if any) joins so a worktree-target
  // purge also finds its chats and their history (REG-3022 C4).
  const joins = {
    workspace: Prisma.sql`JOIN cloud_accounts a ON a.id = r.account_id`,
    chat: Prisma.sql`JOIN cloud_workspaces w ON w.id = r.workspace_id JOIN cloud_accounts a ON a.id = w.account_id LEFT JOIN cloud_worktrees wt ON wt.id = r.cloud_worktree_id`,
    history: Prisma.sql`JOIN cloud_chats c ON c.id = r.chat_id JOIN cloud_workspaces w ON w.id = c.workspace_id JOIN cloud_accounts a ON a.id = w.account_id LEFT JOIN cloud_worktrees wt ON wt.id = c.cloud_worktree_id`,
    worktree: Prisma.sql`JOIN cloud_workspaces w ON w.id = r.cloud_workspace_id JOIN cloud_accounts a ON a.id = w.account_id`,
  }[kind];
  const target =
    kind === 'history'
      ? Prisma.sql`c.external_id::text`
      : Prisma.sql`r.external_id::text`;
  const targetScope =
    scope.targetExternalId === undefined
      ? Prisma.empty
      : kind === 'workspace'
        ? Prisma.sql`AND ${target} = ${scope.targetExternalId}`
        : kind === 'worktree'
          ? Prisma.sql`AND (${target} = ${scope.targetExternalId} OR w.external_id::text = ${scope.targetExternalId})`
          : Prisma.sql`AND (${target} = ${scope.targetExternalId} OR w.external_id::text = ${scope.targetExternalId} OR wt.external_id::text = ${scope.targetExternalId})`;
  // A worktree stays due after its Core purge while a checkpoint ref still
  // has a scheduled cleanup (D8): its next attempt is kept for that.
  const open =
    kind === 'worktree'
      ? Prisma.sql`(r.core_purged_at IS NULL OR r.core_purge_next_attempt_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM cloud_worktree_repositories cr
          WHERE cr.cloud_worktree_id = r.id
            AND cr.checkpoint_ref_cleanup ->> 'scope' IS DISTINCT FROM 'checkpoint-namespace'
            AND jsonb_path_exists(cr.checkpoint_ref_cleanup,
              '$.refs.* ? (@.status == "deleted" || @.status == "absent")')))`
      : Prisma.sql`r.core_purged_at IS NULL`;
  const predicate = Prisma.sql`${kind === 'history' ? Prisma.sql`c.purged_at IS NOT NULL` : Prisma.sql`r.purged_at IS NOT NULL`}
    AND ${open} AND (r.core_purge_next_attempt_at IS NULL OR r.core_purge_next_attempt_at <= ${now})
    AND (r.core_purge_lease_expires_at IS NULL OR r.core_purge_lease_expires_at <= ${now})
    ${scope.userId === undefined ? Prisma.empty : Prisma.sql`AND a.user_id = ${scope.userId}`}
    ${targetScope}`;
  return {
    table,
    joins,
    predicate,
    identity: Prisma.raw(
      {
        workspace: 'core_sandbox_id',
        chat: 'core_agent_session_id',
        history: 'core_agent_session_id',
        // A tombstoned worktree keeps its lifecycle revision: the claim's
        // identity fence (C4), checked again by every acknowledgement.
        worktree: 'lifecycle_revision::text',
      }[kind],
    ),
  };
}
/** Leases are committed before any external I/O and fence every acknowledgement. */
export async function claimCloudTrashResources(
  kind: ResourceKind,
  now: Date,
  limit: number,
  scope: PurgeScope = {},
): Promise<readonly PurgeClaim[]> {
  if (limit <= 0) return [];
  const lease = new Date(now.getTime() + CLOUD_TRASH_PURGE_LEASE_MS);
  const { table, joins, predicate, identity } = claimQuery(kind, now, scope);
  const rows = await prisma.$transaction(
    async (tx): Promise<ClaimRow[]> => tx.$queryRaw<ClaimRow[]>`
    WITH candidates AS (SELECT r.id FROM ${table} r ${joins} WHERE ${predicate}
      ORDER BY r.core_purge_next_attempt_at ASC NULLS FIRST, r.id ASC FOR UPDATE OF r SKIP LOCKED LIMIT ${limit})
    UPDATE ${table} r SET core_purge_lease_expires_at = ${lease}, core_purge_attempts = r.core_purge_attempts + 1
    FROM candidates WHERE r.id = candidates.id RETURNING r.id, r.${identity} AS "coreIdentity", r.core_purge_attempts AS attempts, r.core_delete_requested_at AS "deleteRequestedAt"
  `,
  );
  return rows.map((row): PurgeClaim => ({ ...row, kind, lease }));
}
async function hasDueResources(
  kind: ResourceKind,
  now: Date,
  scope: PurgeScope,
): Promise<boolean> {
  const { table, joins, predicate } = claimQuery(kind, now, scope);
  const rows = await prisma.$queryRaw<
    { id: number }[]
  >`SELECT r.id FROM ${table} r ${joins} WHERE ${predicate} LIMIT 1`;
  return rows.length > 0;
}
async function acknowledge(
  claim: PurgeClaim,
  data: {
    coreDeleteRequestedAt?: Date;
    corePurgedAt?: Date;
    corePurgeNextAttemptAt: Date | null;
    corePurgeLeaseExpiresAt: null;
  },
): Promise<boolean> {
  const common = {
    id: claim.id,
    corePurgeLeaseExpiresAt: claim.lease,
    corePurgedAt: null,
  };
  const updated =
    claim.kind === 'workspace'
      ? await prisma.cloudWorkspace.updateMany({
          where: { ...common, coreSandboxId: claim.coreIdentity },
          data,
        })
      : claim.kind === 'chat'
        ? await prisma.cloudChat.updateMany({
            where: { ...common, coreAgentSessionId: claim.coreIdentity ?? '' },
            data,
          })
        : await prisma.cloudChatCoreSession.updateMany({
            where: { ...common, coreAgentSessionId: claim.coreIdentity ?? '' },
            data,
          });
  return updated.count === 1;
}
/**
 * The provisioning claims of a chat's project that hold its purge. A Cowork
 * chat waits on every claim of its project, exactly as before. A worktree
 * chat (REG-3022 C4, R72) waits only on the session claims that name it:
 * another chat's unsent start in the same repository project is that chat's
 * own barrier, and must not hold this chat, its worktree's sandboxes or their
 * refs. A claim that names no chat (an unreadable or project-level token)
 * holds a worktree chat only until the quiet window after the chat's
 * tombstone has passed.
 */
function claimsHoldingChat(
  chat: {
    readonly id: number;
    readonly cloudWorktreeId: number | null;
    readonly purgedAt: Date | null;
    readonly workspace: { readonly coreProvisioningClaims: string[] };
  },
  now: Date,
): string[] {
  const claims = chat.workspace.coreProvisioningClaims;
  if (chat.cloudWorktreeId === null) return claims;
  const quiet =
    chat.purgedAt !== null &&
    now.getTime() - chat.purgedAt.getTime() > WORKTREE_PURGE_QUIET_WINDOW_MS;
  return claims.filter((token) => {
    const parsed = parseCloudProvisioningClaim(token);
    return parsed?.kind === 'session' ? parsed.chatId === chat.id : !quiet;
  });
}
/**
 * A worktree chat's own session starts that Core answered with a typed
 * not-found in this pass settle as absent once the quiet window after the
 * chat's tombstone has passed (REG-3022 R77; decided again under the lock).
 * A purged chat gets no new start, and one sent before lands within the
 * window, so its own unsent start can no longer hold the chat, its worktree's
 * sandboxes or their refs forever. A Cowork chat keeps every barrier.
 */
async function settleAbsentWorktreeChatStarts(
  chat: {
    readonly id: number;
    readonly externalId: string;
    readonly cloudWorktreeId: number | null;
    readonly purgedAt: Date | null;
  },
  notFound: readonly string[],
  now: Date,
): Promise<void> {
  if (
    chat.cloudWorktreeId === null ||
    chat.purgedAt === null ||
    notFound.length === 0 ||
    now.getTime() - chat.purgedAt.getTime() <= WORKTREE_PURGE_QUIET_WINDOW_MS
  ) {
    return;
  }
  const settled = await settleAbsentWorktreeChatClaims({
    chatId: chat.id,
    tokens: notFound,
    now,
  });
  if (settled.length > 0) {
    log.info('cloud trash settled a worktree chat start absent', {
      chatExternalId: chat.externalId,
      settled: settled.length,
    });
  }
}
async function deleteClaimedSession(
  claim: PurgeClaim,
  signal: AbortSignal,
  now: Date,
): Promise<{ complete: boolean; accepted: boolean }> {
  const history =
    claim.kind === 'history'
      ? await prisma.cloudChatCoreSession.findUnique({
          where: { id: claim.id },
          include: {
            chat: { include: { workspace: { include: { account: true } } } },
          },
        })
      : null;
  let chat =
    history?.chat ??
    (await prisma.cloudChat.findUnique({
      where: { id: claim.id },
      include: { workspace: { include: { account: true } } },
    }));
  if (!chat || chat.purgedAt === null || (claim.kind === 'history' && !history))
    return { complete: false, accepted: false };
  const holding = claimsHoldingChat(chat, now);
  if (holding.length > 0) {
    const { notFound } = await reconcileCloudSessionProvisioning(
      { ...chat.workspace, coreProvisioningClaims: holding },
      signal,
    );
    await settleAbsentWorktreeChatStarts(chat, notFound, now);
    const refreshed = await prisma.cloudChat.findUnique({
      where: { id: chat.id },
      include: { workspace: { include: { account: true } } },
    });
    if (!refreshed) return { complete: false, accepted: false };
    chat = refreshed;
  }
  const row = history ?? chat;
  const facade = getCoreFacade();
  const accountId = chat.workspace.account.coreContextAccountId;
  if (row.coreAgentSessionId !== claim.coreIdentity)
    return { complete: false, accepted: false };
  if (!row.coreAgentSessionId) {
    log.warn('cloud trash session identity unresolved', {
      chatExternalId: chat.externalId,
      clientIdempotencyKey: chat.externalId,
      provisioningState: chat.provisioningState,
    });
    try {
      const recovered = await facade.findAgentSessionByClientIdempotencyKey(
        accountId,
        chat.externalId,
        { signal },
      );
      // This row has no recorded identity, so its billing proof cannot cover
      // the tombstone. Keep it pending instead of adopting an unreadable session.
      if (recovered.deleted)
        throw new Error(
          'Deleted provisioning session lacks billing settlement',
        );
      await prisma.cloudChat.updateMany({
        where: {
          id: chat.id,
          coreAgentSessionId: '',
          corePurgeLeaseExpiresAt: claim.lease,
        },
        data: {
          coreAgentSessionId: recovered.id,
          corePurgeLeaseExpiresAt: null,
        },
      });
    } catch (error) {
      // A new row whose every mint was durably fenced, with no outstanding
      // attempts, cannot acquire an identity after purge. Legacy/crashed rows
      // keep their uncertainty; only the typed lookup absence closes this case.
      if (
        error instanceof CoreApiError &&
        error.status === 404 &&
        error.code === 'AGENT_SESSION_NOT_FOUND' &&
        chat.coreProvisioningTracked &&
        claimsHoldingChat(chat, now).length === 0
      ) {
        await prisma.cloudChat.updateMany({
          where: {
            id: chat.id,
            coreAgentSessionId: '',
            corePurgeLeaseExpiresAt: claim.lease,
          },
          data: { provisioningState: 'FAILED' },
        });
        return { complete: true, accepted: false };
      }
      throw error;
    }
    return { complete: false, accepted: false };
  }
  const unresolved = claimsHoldingChat(chat, now);
  if (unresolved.length > 0) {
    log.warn('cloud trash waits for unresolved provisioning claims', {
      workspaceId: chat.workspaceId,
      claims: unresolved,
    });
    return { complete: false, accepted: false };
  }
  if (row.usageSettledAt === null) {
    if (row.coreDeleteRequestedAt !== null)
      throw new Error('Core deletion lacks persisted billing settlement');
    // Cancellation remains readable; only the terminal-tail proof may retire billing.
    try {
      await facade.cancelAgentSession(accountId, row.coreAgentSessionId, {
        signal,
      });
    } catch (error) {
      // Completed and superseded sessions still need their final usage settled.
      if (
        !(error instanceof CoreApiError) ||
        error.status !== 409 ||
        error.code !== 'AGENT_SESSION_ALREADY_TERMINAL'
      )
        throw error;
    }
    await syncChatUsage(chat.externalId, {
      ...(history ? { historyId: history.id } : {}),
      signal,
    });
    const settled = history
      ? await prisma.cloudChatCoreSession.findUnique({
          where: { id: history.id },
        })
      : await prisma.cloudChat.findUnique({ where: { id: chat.id } });
    if (
      !settled ||
      settled.coreAgentSessionId !== claim.coreIdentity ||
      settled.usageSettledAt === null
    )
      return { complete: false, accepted: false };
  }
  signal.throwIfAborted();
  const result = await facade.deleteAgentSession(
    accountId,
    row.coreAgentSessionId,
    { signal },
  );
  return { complete: result.complete, accepted: true };
}
async function deleteClaimedWorkspace(
  claim: PurgeClaim,
  signal: AbortSignal,
): Promise<{ complete: boolean; accepted: boolean }> {
  let workspace = await prisma.cloudWorkspace.findUnique({
    where: { id: claim.id },
    include: {
      account: true,
      chats: { include: { coreSessionHistory: true } },
      worktrees: { select: { corePurgedAt: true } },
    },
  });
  if (
    !workspace ||
    workspace.purgedAt === null ||
    workspace.coreSandboxId !== claim.coreIdentity
  )
    return { complete: false, accepted: false };
  if (workspace.coreProvisioningClaims.length > 0) {
    await reconcileCloudSessionProvisioning(workspace, signal);
    workspace = await prisma.cloudWorkspace.findUnique({
      where: { id: claim.id },
      include: {
        account: true,
        chats: { include: { coreSessionHistory: true } },
        worktrees: { select: { corePurgedAt: true } },
      },
    });
    if (!workspace) return { complete: false, accepted: false };
  }
  if (workspace.coreProvisioningClaims.length > 0) {
    log.warn('cloud trash waits for unresolved provisioning claims', {
      workspaceId: workspace.id,
      claims: workspace.coreProvisioningClaims,
    });
    return { complete: false, accepted: false };
  }
  // A crashed finalizer may leave PENDING after recording and releasing its
  // mint claim. Confirmed Core cleanup and the durable claim barrier above
  // already prove there is no session left for that finalizer to create.
  // A repository project completes only after every worktree's Core purge
  // (REG-3022 C4); a worktree's ref cleanup never holds it open.
  if (
    workspace.installedFromTemplateClaimToken !== null ||
    workspace.worktrees.some((worktree) => worktree.corePurgedAt === null) ||
    workspace.chats.some(
      (chat) =>
        chat.corePurgedAt === null ||
        chat.coreSessionHistory.some(
          (session) => session.corePurgedAt === null,
        ),
    )
  )
    return { complete: false, accepted: false };
  if (workspace.coreSandboxId === null) {
    // An unresolved mint is ambiguous, even after its timeout: never invent absence.
    return { complete: workspace.sandboxMintedAt === null, accepted: false };
  }
  const result = await getCoreFacade().deleteSandbox(
    workspace.account.coreContextAccountId,
    workspace.coreSandboxId,
    { signal },
  );
  return { complete: result.complete, accepted: true };
}
/** A claimed worktree, with the lifecycle revision its claim read. */
function worktreeClaimOf(claim: PurgeClaim): WorktreePurgeClaim {
  const revision = Number(claim.coreIdentity);
  return {
    id: claim.id,
    lease: claim.lease,
    // An unreadable identity fences every acknowledgement out.
    lifecycleRevision: Number.isSafeInteger(revision) ? revision : -1,
    deleteRequestedAt: claim.deleteRequestedAt,
  };
}

/** What one claimed resource's pass did. */
type ClaimOutcome = 'session' | 'sandbox' | 'worktree' | 'settled' | 'deferred';

interface Sweep {
  readonly now: Date;
  readonly deadline: number;
  worktreeDependencies: CloudWorktreePurgeDependencies | undefined;
}

/** A chat or history session, or a project's sandbox. */
async function purgeClaimedResource(
  kind: Exclude<ResourceKind, 'worktree'>,
  claim: PurgeClaim,
  now: Date,
  signal: AbortSignal,
  retryAt: Date,
): Promise<ClaimOutcome> {
  const outcome =
    kind === 'workspace'
      ? await deleteClaimedWorkspace(claim, signal)
      : await deleteClaimedSession(claim, signal, now);
  const changed = await acknowledge(claim, {
    corePurgeLeaseExpiresAt: null,
    corePurgeNextAttemptAt: outcome.complete ? null : retryAt,
    ...(outcome.accepted
      ? { coreDeleteRequestedAt: claim.deleteRequestedAt ?? now }
      : {}),
    ...(outcome.complete ? { corePurgedAt: now } : {}),
  });
  if (!changed || !outcome.complete) return 'deferred';
  return kind === 'workspace' ? 'sandbox' : 'session';
}

/**
 * A repository worktree (REG-3022 C4): its own module advances it and
 * acknowledges under its own guards (lease, lifecycle revision, tombstone,
 * and a completion decided again under the worktree lock).
 */
async function purgeClaimedWorktree(
  claim: PurgeClaim,
  sweep: Sweep,
  signal: AbortSignal,
  retryAt: Date,
): Promise<ClaimOutcome> {
  sweep.worktreeDependencies ??=
    await createDefaultCloudWorktreePurgeDependencies();
  const advanced = await advanceWorktreePurge(worktreeClaimOf(claim), {
    now: sweep.now,
    signal,
    retryAt,
    deps: sweep.worktreeDependencies,
  });
  if (advanced === 'purged') return 'worktree';
  return advanced === 'settled' ? 'settled' : 'deferred';
}

/** One claimed resource's pass; any failure defers it on its backoff. */
async function purgeClaim(
  kind: ResourceKind,
  claim: PurgeClaim,
  sweep: Sweep,
): Promise<ClaimOutcome> {
  const retryAt = new Date(
    sweep.now.getTime() +
      Math.min(3_600_000, 60_000 * 2 ** Math.min(6, claim.attempts - 1)),
  );
  try {
    if (Date.now() >= sweep.deadline)
      throw new Error('Cloud trash sweep deadline reached');
    const signal = AbortSignal.timeout(
      Math.max(1, sweep.deadline - Date.now()),
    );
    return kind === 'worktree'
      ? await purgeClaimedWorktree(claim, sweep, signal, retryAt)
      : await purgeClaimedResource(kind, claim, sweep.now, signal, retryAt);
  } catch (error) {
    log.warn('cloud trash Core cleanup deferred', {
      kind,
      id: claim.id,
      attempts: claim.attempts,
      error: error instanceof Error ? error.message : String(error),
    });
    if (kind === 'worktree') {
      await deferWorktreePurge(worktreeClaimOf(claim), retryAt, sweep.now);
    } else {
      await acknowledge(claim, {
        corePurgeLeaseExpiresAt: null,
        corePurgeNextAttemptAt: retryAt,
      });
    }
    return 'deferred';
  }
}

export async function purgeCorePendingItems(
  input: {
    now?: Date;
    limit?: number;
    deadlineMs?: number;
    userId?: number;
    targetExternalId?: string;
    /** REG-3022 C4: Core and GitHub calls of a worktree purge (tests). */
    worktreeDependencies?: CloudWorktreePurgeDependencies;
  } = {},
): Promise<{
  sessionsDeleted: number;
  sandboxesDeleted: number;
  /** Worktrees whose Core resources this sweep confirmed deleted. */
  worktreesDeleted: number;
  deferred: number;
  hasMore: boolean;
}> {
  const result = {
    sessionsDeleted: 0,
    sandboxesDeleted: 0,
    worktreesDeleted: 0,
    deferred: 0,
    hasMore: false,
  };
  const now = input.now ?? new Date();
  const sweep: Sweep = {
    now,
    deadline: input.deadlineMs ?? Date.now() + 45_000,
    worktreeDependencies: input.worktreeDependencies,
  };
  // Chats and their history before the worktrees that wait for them, and
  // worktrees before the projects that wait for them.
  const kinds: readonly ResourceKind[] = [
    'chat',
    'history',
    'worktree',
    'workspace',
  ];
  const counters = {
    session: 'sessionsDeleted',
    sandbox: 'sandboxesDeleted',
    worktree: 'worktreesDeleted',
    deferred: 'deferred',
  } as const;
  let remaining = boundedLimit(input.limit);
  for (const [index, kind] of kinds.entries()) {
    if (remaining <= 0 || Date.now() >= sweep.deadline) break;
    const budget = Math.ceil(remaining / (kinds.length - index));
    const claims = await claimCloudTrashResources(kind, now, budget, input);
    remaining -= claims.length;
    for (const claim of claims) {
      const outcome = await purgeClaim(kind, claim, sweep);
      if (outcome !== 'settled') result[counters[outcome]] += 1;
    }
  }
  for (const kind of kinds)
    result.hasMore ||= await hasDueResources(kind, now, input);
  return result;
}
