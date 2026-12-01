import 'server-only';
import type { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  lockCloudMemoryFacts,
  recheckCloudMemoryFacts,
} from './cloud-trusted-admission';
import { refuse } from '@/lib/web-core/operations';
import {
  CLOUD_MEMORY_SETTINGS_SELECT,
  resolveCloudMemoryScopeWithSettings,
  type CloudMemoryAdmission,
  type CloudMemoryReadAuthorization,
} from './cloud-memory-policy';
import { isMemoryOriginBlocked } from './settings-service';
import { isLockNotAvailable } from '@/lib/prisma-serializable';

/** Lock the union of work/source parents in row-ID order before cloud locks.
 * Work membership is authority; source policies only filter actual origins. */
async function lockCloudMemoryOrganizationAuthority(
  tx: Prisma.TransactionClient,
  admission: Pick<CloudMemoryAdmission, 'organizationId' | 'ownerUserId'>,
  organizationIds: readonly (string | null)[],
): Promise<void> {
  const origins = [
    ...new Set(organizationIds.filter((id) => id !== null)),
  ].sort();
  if (admission.organizationId === null && origins.length === 0) return;
  // One sorted union prevents crossed work/source requests taking opposite locks.
  // Parent locks also fence the first source-config insert through its FK.
  await tx.$queryRaw`
    SELECT id FROM organizations
    WHERE id = ${admission.organizationId} OR external_id = ANY(${origins}::uuid[])
    ORDER BY id FOR UPDATE
  `;
  if (admission.organizationId !== null) {
    // Membership is a trigger table: a legacy writer (refunded-seat teardown,
    // an account deletion cascade) locks this row, then waits for the
    // organization held above, so take it without waiting. The membership
    // trigger already makes every such write wait for that organization.
    // Membership precedes config locks, as in cloud gateway credential writes.
    await lockWithoutWaiting(
      () => tx.$queryRaw`
        SELECT user_id FROM organization_users
        WHERE organization_id = ${admission.organizationId}
          AND user_id = ${admission.ownerUserId} FOR SHARE NOWAIT
      `,
    );
  }
  if (origins.length > 0) {
    await tx.$queryRaw`
      SELECT id FROM organization_configs
      WHERE organization_id IN (SELECT id FROM organizations WHERE external_id = ANY(${origins}::uuid[]))
      ORDER BY organization_id FOR SHARE
    `;
  }
}

/** The exact project's lifecycle/private policy is held before scope/settings. */
async function lockCloudMemoryProjectPolicy(
  tx: Prisma.TransactionClient,
  admission: Pick<CloudMemoryAdmission, 'project'>,
): Promise<void> {
  if (admission.project.kind !== 'tracked') return;
  const projectId = admission.project.projectId;
  // Project writers lock this row before their trigger takes the organization
  // held here. Never wait in that reverse order.
  const project = await lockWithoutWaiting(
    () => tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM tracked_workspaces
      WHERE external_id = ${projectId}::uuid FOR SHARE NOWAIT
    `,
  );
  if (project.length !== 1) throw readAuthorizationChanged();
}

/**
 * Run one NOWAIT row lock taken after the organization. A held row (55P03
 * only) refuses, and the transaction rolls back with nothing written or
 * disclosed. Any other error propagates and still aborts the transaction.
 */
async function lockWithoutWaiting<T>(lock: () => Promise<T>): Promise<T> {
  try {
    return await lock();
  } catch (error) {
    if (isLockNotAvailable(error)) throw readAuthorizationChanged();
    throw error;
  }
}

/** A retained record whose bytes the caller decrypted before the fence. */
export interface CloudMemoryRecord {
  readonly scopeId: number;
  readonly source: 'document' | 'note';
  readonly id: bigint;
}

/**
 * The single disclosure commit point, including subsequent reads of an
 * already-exposed chat. Callers finish every Core read and deadline check
 * first; nothing here performs network I/O. Authority is checked once
 * every lock is held, caller writes share the transaction, and a final
 * recheck precedes commit, so any refusal rolls back every write.
 *
 * Global organization lock order (CAN-5640). Every mode named here is fixed.
 * 1. `users` rows (owner or actor), before any organization.
 * 2. `organizations` rows FOR UPDATE, several in id order. Taken first by the
 *    authority writers (team-service membership, sub-team, config and
 *    organization writers), by grant writers (`replaceGrants`,
 *    `setOrganizationProjectEveryoneGrant`), by direct membership writers
 *    (role change, memory participation, profile overrides) and by this fence.
 * 3. Then their other rows, with normal blocking waits in those writers.
 *
 * Legacy trigger order. The personal-organization triggers make every write
 * to `organization_users` and to each table with an organization FK
 * (`tracked_workspaces`, `workspace_audit_events`, `cloud_workspaces`,
 * `organization_teams`, ...) take that organization FOR UPDATE, and an
 * UPDATE or DELETE locks its row first. About a hundred writers (cloud
 * workspace, project and audit writers, refunded-seat teardown, account
 * deletion cascades) therefore lock a trigger-table row and then wait for the
 * organization. They are not reordered. Instead, this memory admission and
 * disclosure transaction never waits for a trigger-table row once it holds
 * the organization: membership, the cloud workspace and the project are
 * taken NOWAIT, and a held row refuses the read (fail closed, nothing
 * disclosed). This is deadlock avoidance by non-blocking acquisition, not a
 * reordering of those writers, and it applies to memory transactions only:
 * ordinary chat sends, team writers and grant writers keep blocking waits.
 *
 * After the cloud workspace, the worktree and chat are not trigger tables and
 * cloud writers take the workspace before them, so those waits stay blocking,
 * as do organization configs (written only after the organization lock) and
 * memory scopes and settings (whose writers never request an organization).
 */
export async function claimCloudMemoryExposure(
  admission: CloudMemoryAdmission,
  authorization: CloudMemoryReadAuthorization,
  options: {
    origins?: readonly (string | null)[];
    records?: readonly CloudMemoryRecord[];
    write?: (tx: Prisma.TransactionClient) => Promise<void>;
  } = {},
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockCloudMemoryOwner(tx, admission.ownerUserId);
    await lockCloudMemoryOrganizationAuthority(
      tx,
      admission,
      options.origins ?? [],
    );
    // Cloud workspace writers lock that row, then their trigger waits for the
    // organization held above; take it without waiting.
    const expected = await lockCloudMemoryFacts(
      tx,
      admission,
      async (client, workspaceId) => {
        await lockWithoutWaiting(
          () => client.$queryRaw`
            SELECT id FROM cloud_workspaces WHERE id = ${workspaceId}
            FOR UPDATE NOWAIT
          `,
        );
      },
    );
    await lockCloudMemoryProjectPolicy(tx, admission);
    await lockReadScopesAndSettings(tx, admission, authorization);
    const check = async (): Promise<void> => {
      // Owner status, current accepted turn, isolation and project facts.
      await recheckCloudMemoryFacts(tx, admission, expected);
      for (const origin of options.origins ?? []) {
        if (origin !== null && (await isMemoryOriginBlocked(origin, tx)))
          throw readAuthorizationChanged();
      }
      await recheckCloudMemoryAuthorization(tx, admission, authorization);
      await recheckCloudMemoryRecords(tx, options.records ?? []);
    };
    await check();
    if (options.write !== undefined) await options.write(tx);
    await check();
    const chat = await tx.cloudChat.findUniqueOrThrow({
      where: { externalId: expected.chatId },
      select: { memoryUsedAt: true },
    });
    // Preserve the first exposure timestamp on subsequent private reads.
    await tx.cloudChat.update({
      where: { externalId: expected.chatId },
      data: { memoryUsedAt: chat.memoryUsedAt ?? new Date() },
    });
  });
}

/**
 * Users-first, like every users-row writer (account disable and restore,
 * organization creation, ledger and gateway writers). FOR NO KEY UPDATE waits
 * for a status UPDATE and those writers' FOR UPDATE but not for FK inserts.
 */
async function lockCloudMemoryOwner(
  tx: Prisma.TransactionClient,
  ownerUserId: number,
): Promise<void> {
  const owner = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM users WHERE id = ${ownerUserId} FOR NO KEY UPDATE
  `;
  if (owner.length !== 1) throw readAuthorizationChanged();
}

/**
 * Retention deletes records under the scope lock without moving scope heads,
 * so each decrypted record must still exist once that lock is held.
 */
async function recheckCloudMemoryRecords(
  tx: Prisma.TransactionClient,
  records: readonly CloudMemoryRecord[],
): Promise<void> {
  for (const record of records) {
    const found =
      record.source === 'document'
        ? await tx.memoryDocumentVersion.findFirst({
            where: {
              id: record.id,
              memoryScopeId: record.scopeId,
              revisionRemoved: null,
            },
            select: { id: true },
          })
        : await tx.memoryNote.findFirst({
            where: {
              id: record.id,
              memoryScopeId: record.scopeId,
              state: { in: ['PENDING', 'CONSOLIDATED'] },
            },
            select: { id: true },
          });
    if (found === null) throw readAuthorizationChanged();
  }
}

function readAuthorizationChanged(): Error {
  return refuse(
    'failed_precondition',
    'Memory authorization changed. Try again.',
  );
}

async function lockReadScopesAndSettings(
  tx: Prisma.TransactionClient,
  admission: CloudMemoryAdmission,
  authorization: CloudMemoryReadAuthorization,
): Promise<void> {
  const ids = authorization.scopes.map(({ id }) => id);
  const locked = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM memory_sync_scopes
    WHERE id = ANY(${ids}::int[]) AND user_id = ${admission.ownerUserId}
    ORDER BY id FOR UPDATE
  `;
  if (locked.length !== ids.length) throw readAuthorizationChanged();
  await tx.$queryRaw`
    SELECT id FROM memory_sync_settings
    WHERE user_id = ${admission.ownerUserId} FOR SHARE
  `;
}

async function recheckCloudMemoryAuthorization(
  tx: Prisma.TransactionClient,
  admission: CloudMemoryAdmission,
  authorization: CloudMemoryReadAuthorization,
): Promise<void> {
  const settings = await tx.memorySyncSettings.findUnique({
    where: { userId: admission.ownerUserId },
    select: CLOUD_MEMORY_SETTINGS_SELECT,
  });
  if (
    settings === null ||
    settings.id !== authorization.settingsId ||
    settings.revision !== authorization.consentRevision
  )
    throw readAuthorizationChanged();
  // No rollout, Core or other network calls under these locks. This rereads
  // membership, exact project/private policy, modes and ACTIVE scope heads.
  const decision = await resolveCloudMemoryScopeWithSettings(
    admission,
    settings,
    tx,
  );
  if (
    !(
      decision.kind === 'allowed' &&
      decision.scopes.length === authorization.scopes.length &&
      authorization.scopes.every((scope) =>
        decision.scopes.some(
          (row) =>
            row.id === scope.id &&
            row.externalId === scope.externalId &&
            row.kind === scope.kind &&
            row.projectExternalId === scope.projectExternalId &&
            row.revision === scope.revision &&
            row.feedGeneration === scope.feedGeneration &&
            row.changeSeq === scope.changeSeq,
        ),
      )
    )
  )
    throw readAuthorizationChanged();
}
