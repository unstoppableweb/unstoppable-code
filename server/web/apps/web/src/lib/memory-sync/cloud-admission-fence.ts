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

async function lockCloudMemoryOrganizationAuthority(
  tx: Prisma.TransactionClient,
  admission: Pick<CloudMemoryAdmission, 'organizationId' | 'ownerUserId'>,
  organizationIds: readonly (string | null)[],
): Promise<void> {
  const origins = [
    ...new Set(organizationIds.filter((id) => id !== null)),
  ].sort();
  if (admission.organizationId === null && origins.length === 0) return;
  await tx.$queryRaw`
    SELECT id FROM organizations
    WHERE id = ${admission.organizationId} OR external_id = ANY(${origins}::uuid[])
    ORDER BY id FOR UPDATE
  `;
  if (admission.organizationId !== null) {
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

async function lockCloudMemoryProjectPolicy(
  tx: Prisma.TransactionClient,
  admission: Pick<CloudMemoryAdmission, 'project'>,
): Promise<void> {
  if (admission.project.kind !== 'tracked') return;
  const projectId = admission.project.projectId;
  const project = await lockWithoutWaiting(
    () => tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM tracked_workspaces
      WHERE external_id = ${projectId}::uuid FOR SHARE NOWAIT
    `,
  );
  if (project.length !== 1) throw readAuthorizationChanged();
}

async function lockWithoutWaiting<T>(lock: () => Promise<T>): Promise<T> {
  try {
    return await lock();
  } catch (error) {
    if (isLockNotAvailable(error)) throw readAuthorizationChanged();
    throw error;
  }
}

export interface CloudMemoryRecord {
  readonly scopeId: number;
  readonly source: 'document' | 'note';
  readonly id: bigint;
}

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
    await tx.cloudChat.update({
      where: { externalId: expected.chatId },
      data: { memoryUsedAt: chat.memoryUsedAt ?? new Date() },
    });
  });
}

async function lockCloudMemoryOwner(
  tx: Prisma.TransactionClient,
  ownerUserId: number,
): Promise<void> {
  const owner = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM users WHERE id = ${ownerUserId} FOR NO KEY UPDATE
  `;
  if (owner.length !== 1) throw readAuthorizationChanged();
}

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
  const decision = await resolveCloudMemoryScopeWithSettings(
    admission,
    settings,
    tx,
  );
  if (!(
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
  ))
    throw readAuthorizationChanged();
}
