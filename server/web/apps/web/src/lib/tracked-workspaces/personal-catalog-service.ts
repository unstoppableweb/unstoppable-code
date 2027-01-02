import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RepoFingerprint } from '@canopy/protocol/project-identity';
import type { PersonalCatalogRegistration } from '@canopy/protocol/org-projects';
import { resolveRelayDeviceIds } from '@/lib/device-relay/install-binding';
import { loggerFor } from '@/lib/logger';
import { readComputerPresence } from '@/lib/mcp-server/remotes/direct/presence';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import { runSerializableWrite } from './serializable';
import { TrackedWorkspaceServiceError } from './errors';
import { takeLocalCheckoutForRegistration } from './local-checkout-binding';
import {
  heldByAnotherCheckout,
  mergePersonalDuplicates,
  resolveRedirect,
  sameRepositorySet,
} from './project-identity/duplicates';
import { settleCheckoutReturnedToPersonal } from './project-identity/checkout-moves';
import { recordProjectLifecycleEvent } from './project-identity/lifecycle-events';
import {
  refreshFingerprintDigest,
  remoteKeyFromCoordinates,
  repositoryFingerprint,
  writeProjectRepositories,
  type RepositoryEntry,
} from './project-identity/repositories';

const coordinate = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9_.-]+$/);
const counter = z.number().int().min(0).max(2147483646);
const registration: z.ZodType<PersonalCatalogRegistration> = z
  .object({
    personalCatalogId: z.string().uuid(),
    name: z.string().trim().min(1).max(256),
    kind: z.enum(['CODE', 'COWORK']),
    topology: z.enum(['SINGLE_REPO', 'MULTI_REPO']),
    location: z.literal('LOCAL'),
    repositories: z
      .array(
        z
          .object({
            host: coordinate,
            ownerLogin: coordinate,
            repoName: coordinate,
          })
          .strict(),
      )
      .max(100),
    deviceId: z.string().uuid(),
    installationGeneration: counter,
    localWorkspaceId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
    revision: counter,
    restorePersonalCatalog: z.boolean().optional(),
  })
  .strict();
const batch = z
  .object({
    catalogGeneration: counter,
    registrations: z.array(registration).min(1).max(100),
  })
  .strict();
export interface PersonalCatalogRegistrationResult {
  catalogGeneration: number;
  registrations: Array<{ personalCatalogId: string; revision: number }>;
}
export async function getPersonalCatalogGeneration(actor: {
  id: number;
}): Promise<{
  catalogGeneration: number;
  revisions: Record<string, number>;
  minimumInstallationGeneration: number;
}> {
  return runSerializableWrite(async (tx) => {
    const state = await tx.personalCatalogState.findUnique({
      where: { userId: actor.id },
    });
    const projects = await tx.trackedWorkspace.findMany({
      where: {
        ownerType: 'USER',
        ownerUserId: actor.id,
        personalCatalogId: { not: null },
      },
      select: { personalCatalogId: true, revision: true },
      take: 1000,
    });
    const revisions: Record<string, number> = {};
    for (const project of projects)
      if (project.personalCatalogId)
        revisions[project.personalCatalogId] = project.revision;
    const latest = await tx.workspaceInstance.findFirst({
      where: { actorUserId: actor.id },
      orderBy: { installationGeneration: 'desc' },
      select: { installationGeneration: true },
    });
    return {
      catalogGeneration: state?.generation ?? 0,
      revisions,
      minimumInstallationGeneration: (latest?.installationGeneration ?? -1) + 1,
    };
  }, 'Personal catalog changed');
}

type Registration = z.output<typeof registration>;

const REGISTERED_PROJECT_SELECT = {
  id: true,
  state: true,
  revision: true,
  personalCatalogRemoved: true,
  personalRegistrationDigest: true,
  redirectToId: true,
  redirectTo: { select: { ownerType: true } },
  repoListSource: true,
} satisfies Prisma.TrackedWorkspaceSelect;

type RegisteredProject = Prisma.TrackedWorkspaceGetPayload<{
  select: typeof REGISTERED_PROJECT_SELECT;
}>;

const MERGED_ALIAS = {
  state: 'DELETED',
  redirectTo: { is: { ownerType: 'USER' } },
} satisfies Prisma.TrackedWorkspaceWhereInput;

function isMergedAlias(project: RegisteredProject): boolean {
  return (
    project.state === 'DELETED' && project.redirectTo?.ownerType === 'USER'
  );
}

function notRestorable(): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(
    409,
    'This project cannot be restored through catalog enrollment',
    'not_restorable',
  );
}

async function mergedRegistrationTarget(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  project: RegisteredProject,
  item: Registration,
): Promise<number | null> {
  const target = await resolveRedirect(tx, project.id);
  if (target === null || target.id === project.id) return null;
  const row = await tx.trackedWorkspace.findUnique({
    where: { id: target.id },
    select: {
      ownerType: true,
      ownerUserId: true,
      state: true,
      personalCatalogRemoved: true,
    },
  });
  if (row?.ownerType !== 'USER' || row.ownerUserId !== actor.id) return null;
  if (
    row.state === 'DELETED' &&
    row.personalCatalogRemoved &&
    project.personalCatalogRemoved
  )
    return null;
  if (row.state !== 'ACTIVE') throw notRestorable();
  const occupied = await heldByAnotherCheckout(tx, target.id, {
    actorUserId: actor.id,
    deviceId: item.deviceId,
    installationGeneration: item.installationGeneration,
    localWorkspaceId: item.localWorkspaceId,
  });
  return occupied ? null : target.id;
}

async function liveFingerprints(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<RepoFingerprint[]> {
  const rows = await tx.trackedWorkspaceRepository.findMany({
    where: { trackedWorkspaceId, removedAt: null },
    select: {
      remoteKey: true,
      host: true,
      ownerLogin: true,
      repoName: true,
      providerRepoId: true,
    },
  });
  return rows.flatMap((row) => repositoryFingerprint(row) ?? []);
}

async function writeMergedRegistrationRepositories(
  tx: Prisma.TransactionClient,
  alias: RegisteredProject,
  targetId: number,
  item: Registration,
  now: Date,
): Promise<string | null> {
  const entries = registrationRepositories(item);
  const submitted = entries.flatMap(
    (entry) => repositoryFingerprint(entry) ?? [],
  );
  const recorded = await liveFingerprints(tx, alias.id);
  if (alias.repoListSource === null) {
    await writeProjectRepositories(tx, alias.id, entries, now);
    await refreshFingerprintDigest(tx, alias.id);
  }
  if (alias.personalCatalogRemoved || sameRepositorySet(submitted, recorded))
    return null;
  const target = await tx.trackedWorkspace.findUniqueOrThrow({
    where: { id: targetId },
    select: { repoListSource: true },
  });
  if (
    target.repoListSource !== null ||
    sameRepositorySet(submitted, await liveFingerprints(tx, targetId))
  )
    return null;
  await writeProjectRepositories(tx, targetId, entries, now);
  await tx.trackedWorkspace.update({
    where: { id: targetId },
    data: {
      kind: item.kind,
      topology: item.topology,
      revision: { increment: 1 },
    },
  });
  return refreshFingerprintDigest(tx, targetId);
}

async function bindRegisteredCheckout(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  item: Registration,
  trackedWorkspaceId: number,
  catalogGeneration: number,
): Promise<boolean> {
  const identity = {
    trackedWorkspaceId,
    actorUserId: actor.id,
    deviceId: item.deviceId,
    installationGeneration: item.installationGeneration,
  };
  const bindable = await takeLocalCheckoutForRegistration(
    tx,
    {
      actorUserId: actor.id,
      deviceId: item.deviceId,
      installationGeneration: item.installationGeneration,
      localWorkspaceId: item.localWorkspaceId,
    },
    trackedWorkspaceId,
  );
  if (!bindable) return false;
  const where = {
    trackedWorkspaceId_actorUserId_deviceId_installationGeneration: identity,
  };
  const current = await tx.workspaceInstance.findUnique({
    where,
    select: {
      id: true,
      externalId: true,
      state: true,
      localWorkspaceId: true,
      bindingGeneration: true,
    },
  });
  const live = current?.state === 'CLAIMED' || current?.state === 'READY';
  if (live && current?.localWorkspaceId === item.localWorkspaceId) return true;
  const bindingGeneration =
    current === null
      ? catalogGeneration
      : Math.max(current.bindingGeneration + 1, catalogGeneration);
  if (live && current !== null)
    await tx.workspaceOperation.updateMany({
      where: { instanceId: current.id, state: 'PENDING' },
      data: {
        state: 'CANCELLED',
        leaseExpiresAt: null,
        revision: { increment: 1 },
      },
    });
  const now = new Date();
  await tx.workspaceInstance.upsert({
    where,
    create: {
      ...identity,
      localWorkspaceId: item.localWorkspaceId,
      location: 'LOCAL',
      state: 'READY',
      bindingGeneration,
      readyAt: now,
    },
    update: {
      localWorkspaceId: item.localWorkspaceId,
      state: 'READY',
      bindingGeneration,
      detachedAt: null,
      ...(live ? { selectionRevision: { increment: 1 } } : {}),
    },
  });
  if (!live || current === null) return true;
  const project = await tx.trackedWorkspace.findUniqueOrThrow({
    where: { id: trackedWorkspaceId },
    select: { externalId: true },
  });
  await recordProjectLifecycleEvent(tx, {
    trackedWorkspaceId,
    audienceUserId: actor.id,
    event: {
      type: 'instance_detached',
      projectId: project.externalId,
      instanceId: current.externalId,
      deviceId: item.deviceId,
      fencingGeneration: current.bindingGeneration,
      at: now.toISOString(),
    },
  });
  return true;
}

async function settleRegisteredReturnFromOrganization(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  project: { id: number; redirectToId: number | null },
  now: Date,
): Promise<number | null> {
  if (project.redirectToId === null) return null;
  const organization = await tx.trackedWorkspace.findUnique({
    where: { id: project.redirectToId },
    select: { id: true, externalId: true, ownerType: true },
  });
  if (organization?.ownerType !== 'ORGANIZATION') return project.redirectToId;
  await settleCheckoutReturnedToPersonal(tx, {
    actorUserId: actor.id,
    from: organization,
    personalTrackedWorkspaceId: project.id,
    at: now,
  });
  return null;
}

async function registerMergedRegistration(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  input: {
    alias: RegisteredProject;
    targetId: number;
    item: Registration;
    digest: string;
    revision: number;
    catalogGeneration: number;
    mergeDuplicates: boolean;
    now: Date;
  },
): Promise<number> {
  const { alias, targetId, item } = input;
  if (
    alias.personalRegistrationDigest === input.digest &&
    !alias.personalCatalogRemoved
  ) {
    await bindRegisteredCheckout(
      tx,
      actor,
      item,
      targetId,
      input.catalogGeneration,
    );
    return alias.revision;
  }
  if (alias.revision !== input.revision)
    throw new TrackedWorkspaceServiceError(
      409,
      'Project registration changed; refresh its revision',
      'conflict',
    );
  const updated = await tx.trackedWorkspace.update({
    where: { id: alias.id },
    data: {
      name: item.name,
      kind: item.kind,
      topology: item.topology,
      personalRegistrationDigest: input.digest,
      personalCatalogRemoved: false,
      revision: { increment: 1 },
    },
    select: { revision: true },
  });
  const changed = await writeMergedRegistrationRepositories(
    tx,
    alias,
    targetId,
    item,
    input.now,
  );
  await bindRegisteredCheckout(
    tx,
    actor,
    item,
    targetId,
    input.catalogGeneration,
  );
  if (
    input.mergeDuplicates &&
    changed !== null &&
    item.kind === 'CODE' &&
    item.topology === 'SINGLE_REPO'
  )
    await mergePersonalDuplicates(tx, {
      userId: actor.id,
      fingerprintDigest: changed,
      at: input.now,
    });
  return updated.revision;
}

function registrationRepositories(item: Registration): RepositoryEntry[] {
  return item.repositories.map((repository) => ({
    repositoryId: null,
    remoteKey: remoteKeyFromCoordinates(repository),
    host: repository.host,
    ownerLogin: repository.ownerLogin,
    repoName: repository.repoName,
    providerRepoId: null,
    defaultBranch: null,
    directoryName: null,
    sourceKey: null,
    isRoot: false,
  }));
}

export interface RegisterPersonalCatalogOptions {
  mergeDuplicates?: boolean;
}

export async function registerPersonalCatalog(
  actor: { id: number },
  body: unknown,
  options: RegisterPersonalCatalogOptions = {},
): Promise<PersonalCatalogRegistrationResult> {
  const parsed = batch.safeParse(body);
  if (
    !parsed.success ||
    new Set(parsed.data.registrations.map((item) => item.personalCatalogId))
      .size !== parsed.data.registrations.length
  ) {
    throw new TrackedWorkspaceServiceError(
      400,
      'Invalid personal project registration',
      'invalid_request',
    );
  }
  const request = parsed.data;
  return runSerializableWrite(
    async (tx) => {
      const catalog = await tx.personalCatalogState.upsert({
        where: { userId: actor.id },
        create: { userId: actor.id },
        update: {},
      });
      if (catalog.generation !== request.catalogGeneration) {
        throw new TrackedWorkspaceServiceError(
          409,
          'Your web project list was removed. Enable sharing again in Privacy settings to restore it.',
          'personal_catalog_removed',
        );
      }
      const now = new Date();
      const registrations: PersonalCatalogRegistrationResult['registrations'] =
        [];
      for (const item of request.registrations) {
        const { revision, ...payload } = item;
        const digest = createHash('sha256')
          .update(
            JSON.stringify({
              catalogGeneration: request.catalogGeneration,
              ...payload,
            }),
          )
          .digest('hex');
        const existing = await tx.trackedWorkspace.findUnique({
          where: {
            ownerUserId_personalCatalogId: {
              ownerUserId: actor.id,
              personalCatalogId: item.personalCatalogId,
            },
          },
          select: REGISTERED_PROJECT_SELECT,
        });
        if (
          existing &&
          existing.state !== 'ACTIVE' &&
          !(existing.state === 'DELETED' && existing.personalCatalogRemoved) &&
          !isMergedAlias(existing)
        ) {
          throw notRestorable();
        }
        if (
          existing?.state === 'DELETED' &&
          existing.personalCatalogRemoved &&
          (existing.revision !== revision ||
            item.restorePersonalCatalog !== true)
        ) {
          throw new TrackedWorkspaceServiceError(
            409,
            'Project registration changed; refresh its revision',
            'conflict',
          );
        }
        const target =
          existing && isMergedAlias(existing)
            ? await mergedRegistrationTarget(tx, actor, existing, item)
            : null;
        const instances = existing
          ? await tx.workspaceInstance.findMany({
              where: {
                trackedWorkspaceId: {
                  in: target === null ? [existing.id] : [existing.id, target],
                },
                actorUserId: actor.id,
                localWorkspaceId: item.localWorkspaceId,
              },
            })
          : [];
        if (
          instances.some(
            (instance) =>
              instance.deviceId !== item.deviceId &&
              instance.installationGeneration >= item.installationGeneration,
          )
        ) {
          throw new TrackedWorkspaceServiceError(
            409,
            'A copied project registration belongs to another device. Register this installation again.',
            'personal_catalog_device_collision',
          );
        }
        if (
          instances.some(
            (instance) =>
              instance.deviceId === item.deviceId &&
              instance.installationGeneration > item.installationGeneration,
          )
        ) {
          throw new TrackedWorkspaceServiceError(
            409,
            'This installation registration is out of date',
            'personal_catalog_stale_installation',
          );
        }
        if (existing && target !== null) {
          registrations.push({
            personalCatalogId: item.personalCatalogId,
            revision: await registerMergedRegistration(tx, actor, {
              alias: existing,
              targetId: target,
              item,
              digest,
              revision,
              catalogGeneration: request.catalogGeneration,
              mergeDuplicates: options.mergeDuplicates === true,
              now,
            }),
          });
          continue;
        }
        if (
          existing?.state === 'ACTIVE' &&
          existing.personalRegistrationDigest === digest
        ) {
          registrations.push({
            personalCatalogId: item.personalCatalogId,
            revision: existing.revision,
          });
          continue;
        }
        if (existing && existing.revision !== revision) {
          throw new TrackedWorkspaceServiceError(
            409,
            'Project registration changed; refresh its revision',
            'conflict',
          );
        }
        if (!existing && revision !== 0)
          throw new TrackedWorkspaceServiceError(
            409,
            'Project registration revision is out of date',
            'conflict',
          );
        if (
          !existing &&
          (await tx.trackedWorkspace.count({
            where: { ownerUserId: actor.id, personalCatalogId: { not: null } },
          })) >= 1000
        ) {
          throw new TrackedWorkspaceServiceError(
            409,
            'Personal project limit reached',
            'catalog_limit',
          );
        }
        const registrationOwned =
          existing === null || existing.repoListSource === null;
        const data = {
          ...(registrationOwned
            ? { name: item.name, kind: item.kind, topology: item.topology }
            : {}),
          personalRegistrationDigest: digest,
          state: 'ACTIVE' as const,
          personalCatalogRemoved: false,
          deletedAt: null,
          ...(existing && isMergedAlias(existing)
            ? { redirectToId: null }
            : {}),
        };
        const workspace = existing
          ? await tx.trackedWorkspace.update({
              where: { id: existing.id },
              data: { ...data, revision: { increment: 1 } },
            })
          : await tx.trackedWorkspace.create({
              data: {
                ...data,
                name: item.name,
                kind: item.kind,
                topology: item.topology,
                ownerType: 'USER',
                ownerUserId: actor.id,
                createdByUserId: actor.id,
                personalCatalogId: item.personalCatalogId,
                location: 'LOCAL',
                layout: 'TREE',
              },
            });
        let fingerprint = workspace.fingerprintDigest;
        if (registrationOwned) {
          await writeProjectRepositories(
            tx,
            workspace.id,
            registrationRepositories(item),
            now,
          );
          fingerprint = await refreshFingerprintDigest(tx, workspace.id);
        }
        const bound = await bindRegisteredCheckout(
          tx,
          actor,
          item,
          workspace.id,
          request.catalogGeneration,
        );
        const redirectToId = bound
          ? await settleRegisteredReturnFromOrganization(
              tx,
              actor,
              workspace,
              now,
            )
          : workspace.redirectToId;
        if (
          options.mergeDuplicates === true &&
          fingerprint !== null &&
          workspace.kind === 'CODE' &&
          workspace.topology === 'SINGLE_REPO' &&
          redirectToId === null
        ) {
          await mergePersonalDuplicates(tx, {
            userId: actor.id,
            fingerprintDigest: fingerprint,
            at: now,
          });
        }
        registrations.push({
          personalCatalogId: item.personalCatalogId,
          revision: workspace.revision,
        });
      }
      return { catalogGeneration: catalog.generation, registrations };
    },
    'Personal project registration changed',
    { uniqueViolationRetries: 1 },
  );
}

export async function removePersonalCatalog(actor: {
  id: number;
}): Promise<{ catalogGeneration: number }> {
  return runSerializableWrite(async (tx) => {
    await tx.personalCatalogState.upsert({
      where: { userId: actor.id },
      create: { userId: actor.id },
      update: {},
    });
    const state = await tx.personalCatalogState.update({
      where: { userId: actor.id },
      data: { generation: { increment: 1 } },
    });
    const where = {
      ownerType: 'USER' as const,
      ownerUserId: actor.id,
      personalCatalogId: { not: null },
    };
    await tx.trackedWorkspace.updateMany({
      where: {
        ...where,
        OR: [
          { state: 'ACTIVE' },
          { personalCatalogRemoved: true },
          MERGED_ALIAS,
        ],
      },
      data: {
        state: 'DELETED',
        personalCatalogRemoved: true,
        deletedAt: new Date(),
        name: '',
        description: null,
        personalRegistrationDigest: null,
        repoListSource: null,
        portableConfig: Prisma.DbNull,
        fingerprintDigest: null,
        revision: { increment: 1 },
      },
    });
    await tx.trackedWorkspaceRepository.deleteMany({
      where: { trackedWorkspace: where },
    });
    await tx.workspaceInstance.updateMany({
      where: { trackedWorkspace: where },
      data: {
        state: 'DETACHED',
        bindingGeneration: { increment: 1 },
        detachedAt: new Date(),
      },
    });
    return { catalogGeneration: state.generation };
  }, 'Personal catalog removal changed');
}

export const PERSONAL_CATALOG_PRESENCE_TIMEOUT_MS = 2000;

const log = loggerFor('personal-catalog');

export interface PersonalCatalogPresenceDeps {
  resolveRelayDeviceIds(
    userId: number,
    installIds: readonly string[],
  ): Promise<Map<string, string>>;
  readComputerPresence(
    userId: number,
    options?: { timeoutMs?: number },
  ): Promise<readonly { deviceId: string }[]>;
}

const defaultPresenceDeps: PersonalCatalogPresenceDeps = {
  resolveRelayDeviceIds,
  readComputerPresence,
};

async function onlineInstallIds(
  actorId: number,
  installIds: readonly string[],
  deps: PersonalCatalogPresenceDeps,
): Promise<ReadonlySet<string>> {
  if (installIds.length === 0) return new Set();
  const relayDevices = await deps.resolveRelayDeviceIds(actorId, installIds);
  if (relayDevices.size === 0) return new Set();
  const peers = await deps.readComputerPresence(actorId, {
    timeoutMs: PERSONAL_CATALOG_PRESENCE_TIMEOUT_MS,
  });
  const online = new Set(peers.map((peer) => peer.deviceId));
  return new Set(
    [...relayDevices].flatMap(([installId, relayDeviceId]) =>
      online.has(relayDeviceId) ? [installId] : [],
    ),
  );
}

export async function listPersonalCatalog(
  actor: { id: number },
  deps: PersonalCatalogPresenceDeps = defaultPresenceDeps,
): Promise<import('./personal-catalog-view').PersonalCatalogProject[]> {
  const projects = await prisma.trackedWorkspace.findMany({
    where: {
      ownerType: 'USER',
      ownerUserId: actor.id,
      personalCatalogId: { not: null },
      state: 'ACTIVE',
      instances: { some: { actorUserId: actor.id, state: 'READY' } },
    },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: 1000,
    select: {
      externalId: true,
      name: true,
      kind: true,
      updatedAt: true,
      instances: {
        where: { actorUserId: actor.id, state: 'READY' },
        select: { deviceId: true },
      },
    },
  });
  if (projects.length === 0) return [];
  const installIdsOf = (project: (typeof projects)[number]) =>
    project.instances.map((instance) => instance.deviceId.toLowerCase());
  let online: ReadonlySet<string>;
  try {
    online = await onlineInstallIds(
      actor.id,
      [...new Set(projects.flatMap(installIdsOf))],
      deps,
    );
  } catch (error) {
    log.warn('personal_catalog.presence_read_failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    online = new Set();
  }
  return projects.map((project) => ({
    id: project.externalId,
    name: project.name,
    kind: project.kind,
    updatedAt: project.updatedAt.toISOString(),
    online: installIdsOf(project).some((installId) => online.has(installId)),
  }));
}
