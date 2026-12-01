import {
  CLOUD_PROJECT_LIST_MAX,
  CloudProjectCreateRequestSchema,
  CloudProjectInstanceSelectionSchema,
  CloudProjectLifecycleRequestSchema,
  CloudProjectManifestSchema,
  CloudProjectManifestUpdateRequestSchema,
  CloudProjectMatchRequestSchema,
  CloudProjectPortableConfigSchema,
  type CloudProjectEventCursor,
  type CloudProjectInstanceSelection,
  type CloudProjectLifecycleEventsPage,
  type CloudProjectList,
  type CloudProjectLifecycleResponse,
  type CloudProjectManifest,
  type CloudProjectMatchResponse,
  type CloudProjectRepositoryDraft,
} from '@canopy/protocol/memory-sync';
import type { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../../generated/client';
import {
  ProjectRedirectedError,
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from '../errors';
import { runSerializableWrite } from '../serializable';
import { resolveTrackedWorkspaceAccess } from '../tracked-workspace-authorizer';
import { writeAudit } from '../tracked-workspace-mutations';
import {
  heldByAnotherCheckout,
  mergePersonalDuplicates,
  resolveRedirect,
  type CheckoutIdentity,
} from './duplicates';
import {
  readProjectLifecycleEvents,
  recordProjectLifecycleEvent,
} from './lifecycle-events';
import { matchPersonalProject } from './match';
import { orphanProjectMemory } from './memory-hook';
import {
  PROJECT_REPOSITORY_SELECT,
  coordinatesFromRemoteKey,
  manifestRepositories,
  refreshFingerprintDigest,
  writeProjectRepositories,
  type RepositoryEntry,
} from './repositories';

/*
 * One cloud project identity across devices (CAN-5189, contract section 21):
 * create or find a Personal project, match a local workspace to one, read
 * and replace its manifest, record each device's repository selection, and
 * serve its lifecycle events.
 */

/** Personal projects per user, the Personal catalog's own limit. */
const PERSONAL_PROJECTS_MAX = 1000;

const MANIFEST_SELECT = {
  id: true,
  externalId: true,
  revision: true,
  name: true,
  kind: true,
  topology: true,
  repoListSource: true,
  portableConfig: true,
} satisfies Prisma.TrackedWorkspaceSelect;

function invalid(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(400, message, 'invalid_request');
}

function conflict(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(409, message, 'conflict');
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown, message: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalid(message);
  return parsed.data;
}

/** A project's manifest, built from its definition and live repositories. */
export async function loadCloudProjectManifest(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<CloudProjectManifest> {
  const project = await tx.trackedWorkspace.findUniqueOrThrow({
    where: { id: trackedWorkspaceId },
    select: MANIFEST_SELECT,
  });
  const rows = await tx.trackedWorkspaceRepository.findMany({
    where: { trackedWorkspaceId, removedAt: null },
    select: PROJECT_REPOSITORY_SELECT,
    orderBy: { ordinal: 'asc' },
  });
  const { repositories, rootRepositoryId } = manifestRepositories(rows);
  const config = CloudProjectPortableConfigSchema.safeParse(
    project.portableConfig,
  );
  return CloudProjectManifestSchema.parse({
    projectId: project.externalId,
    revision: project.revision,
    name: project.name,
    kind: project.kind === 'COWORK' ? 'cowork' : 'code',
    topology:
      project.topology === 'MULTI_REPO' || repositories.length > 1
        ? 'multi_repo'
        : 'single_repo',
    repoListSource:
      project.repoListSource === 'CANOPY_JSON'
        ? 'canopy_json'
        : 'cloud_manifest',
    rootRepositoryId,
    repositories,
    portableConfig: config.success ? config.data : null,
  });
}

function repositoryEntries(
  drafts: readonly CloudProjectRepositoryDraft[],
): RepositoryEntry[] {
  return drafts.map((draft) => ({
    repositoryId: draft.repositoryId,
    remoteKey: draft.fingerprint.remoteKey,
    ...coordinatesFromRemoteKey(draft.fingerprint.remoteKey),
    providerRepoId: draft.fingerprint.providerRepoId,
    defaultBranch: draft.defaultBranch,
    directoryName: draft.directoryName,
    sourceKey: draft.sourceKey,
    isRoot: draft.root,
  }));
}

function jsonValue(value: unknown): Prisma.InputJsonValue | null {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  if (Array.isArray(value)) return value.map(jsonValue);
  if (typeof value === 'object' && value !== null) {
    const object: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [key, item] of Object.entries(value))
      if (item !== undefined) object[key] = jsonValue(item);
    return object;
  }
  return null;
}

function portableConfigValue(
  config: CloudProjectManifest['portableConfig'],
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return jsonValue(config) ?? Prisma.DbNull;
}

function repoListSourceColumn(
  source: CloudProjectManifest['repoListSource'],
): 'CANOPY_JSON' | 'CLOUD_MANIFEST' {
  return source === 'canopy_json' ? 'CANOPY_JSON' : 'CLOUD_MANIFEST';
}

interface PersonalProjectRow {
  id: number;
  externalId: string;
  ownerUserId: number | null;
  state: 'ACTIVE' | 'ARCHIVED' | 'DELETED';
  redirectToId: number | null;
  revision: number;
  purpose: 'PROJECT' | 'DEFAULT_CHATS';
}

/** Throw the redirect when `project` now leads elsewhere. */
async function refuseRedirected(
  tx: Prisma.TransactionClient,
  project: Pick<PersonalProjectRow, 'id' | 'redirectToId'>,
): Promise<void> {
  if (project.redirectToId === null) return;
  const target = await resolveRedirect(tx, project.id);
  if (target !== null && target.id !== project.id)
    throw new ProjectRedirectedError(target.externalId);
}

/** The caller's own Personal project, live and not redirected. */
async function ownPersonalProject(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  projectExternalId: string,
): Promise<PersonalProjectRow> {
  if (!isUuid(projectExternalId)) throw trackedWorkspaceNotFound();
  const project = await tx.trackedWorkspace.findFirst({
    where: {
      externalId: projectExternalId,
      ownerType: 'USER',
      ownerUserId: actor.id,
    },
    select: {
      id: true,
      externalId: true,
      ownerUserId: true,
      state: true,
      redirectToId: true,
      revision: true,
      purpose: true,
    },
  });
  if (project === null) throw trackedWorkspaceNotFound();
  await refuseRedirected(tx, project);
  if (project.state === 'DELETED') throw trackedWorkspaceNotFound();
  return project;
}

export async function matchCloudProject(
  actor: { id: number },
  body: unknown,
): Promise<CloudProjectMatchResponse> {
  const request = parseBody(
    CloudProjectMatchRequestSchema,
    body,
    'Invalid project match request',
  );
  return prisma.$transaction((tx) => matchPersonalProject(tx, actor, request), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

function notRestorable(): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(
    409,
    'This project was archived or deleted; create it with a new key',
    'not_restorable',
  );
}

/**
 * Answer a create whose key already made a project: that project, or the
 * Personal project it merged into. A project that moved into an organization
 * redirects; an archived or deleted one, its own or the one it merged into,
 * needs a new key. When another checkout of the caller's installation now
 * holds the project it merged into, this checkout could not claim it, so the
 * merged project stands on its own again, as its registration would.
 */
async function existingCreation(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  existing: {
    id: number;
    state: 'ACTIVE' | 'ARCHIVED' | 'DELETED';
    redirectToId: number | null;
    personalCatalogRemoved: boolean;
  },
  checkout: CheckoutIdentity | null,
): Promise<CloudProjectManifest> {
  const target =
    existing.redirectToId === null
      ? null
      : await resolveRedirect(tx, existing.id);
  if (target !== null && target.id !== existing.id) {
    const row = await tx.trackedWorkspace.findUnique({
      where: { id: target.id },
      select: { ownerType: true, ownerUserId: true, state: true },
    });
    if (row?.ownerType !== 'USER' || row.ownerUserId !== actor.id)
      throw new ProjectRedirectedError(target.externalId);
    if (row.state !== 'ACTIVE') throw notRestorable();
    if (
      checkout === null ||
      !(await heldByAnotherCheckout(tx, target.id, checkout))
    )
      return loadCloudProjectManifest(tx, target.id);
    if (existing.personalCatalogRemoved) throw notRestorable();
    await tx.trackedWorkspace.update({
      where: { id: existing.id },
      data: {
        state: 'ACTIVE',
        deletedAt: null,
        redirectToId: null,
        revision: { increment: 1 },
      },
    });
    return loadCloudProjectManifest(tx, existing.id);
  }
  if (existing.state !== 'ACTIVE') throw notRestorable();
  return loadCloudProjectManifest(tx, existing.id);
}

/**
 * Create the caller's Personal project for one workspace, or find it again
 * by `creationKey`. With `mergeDuplicates` and the request's checkout, a
 * single-repository project that duplicates an older one another computer
 * uses becomes its redirect, and the older one answers. Without the checkout
 * a create cannot tell another computer from another checkout on this one,
 * so it keeps its own project.
 */
export async function createPersonalCloudProject(
  actor: { id: number },
  body: unknown,
  options: { mergeDuplicates: boolean },
): Promise<CloudProjectManifest> {
  const request = parseBody(
    CloudProjectCreateRequestSchema,
    body,
    'Invalid project',
  );
  if (request.repositories.some((draft) => draft.repositoryId !== null))
    throw invalid('A new project has no repository IDs yet');
  const checkout: CheckoutIdentity | null =
    request.checkout === undefined
      ? null
      : { actorUserId: actor.id, ...request.checkout };
  return runSerializableWrite(
    async (tx) => {
      const existing = await tx.trackedWorkspace.findUnique({
        where: {
          ownerUserId_personalCatalogId: {
            ownerUserId: actor.id,
            personalCatalogId: request.creationKey,
          },
        },
        select: {
          id: true,
          state: true,
          redirectToId: true,
          personalCatalogRemoved: true,
        },
      });
      if (existing !== null)
        return existingCreation(tx, actor, existing, checkout);
      const count = await tx.trackedWorkspace.count({
        where: { ownerUserId: actor.id, personalCatalogId: { not: null } },
      });
      if (count >= PERSONAL_PROJECTS_MAX)
        throw new TrackedWorkspaceServiceError(
          409,
          'Personal project limit reached',
          'catalog_limit',
        );
      const created = await tx.trackedWorkspace.create({
        data: {
          ownerType: 'USER',
          ownerUserId: actor.id,
          createdByUserId: actor.id,
          personalCatalogId: request.creationKey,
          name: request.name,
          kind: request.kind === 'cowork' ? 'COWORK' : 'CODE',
          topology:
            request.topology === 'multi_repo' ? 'MULTI_REPO' : 'SINGLE_REPO',
          location: 'LOCAL',
          layout: 'TREE',
          repoListSource: repoListSourceColumn(request.repoListSource),
          portableConfig: portableConfigValue(request.portableConfig),
        },
        select: { id: true, externalId: true },
      });
      const now = new Date();
      await writeProjectRepositories(
        tx,
        created.id,
        repositoryEntries(request.repositories),
        now,
      );
      const digest = await refreshFingerprintDigest(tx, created.id);
      await writeAudit(tx, {
        organizationId: null,
        trackedWorkspaceId: created.id,
        actorUserId: actor.id,
        eventType: 'DEFINITION_CREATED',
        changedFields: ['name', 'repositories'],
      });
      if (
        options.mergeDuplicates &&
        checkout !== null &&
        digest !== null &&
        request.kind === 'code' &&
        request.topology === 'single_repo'
      ) {
        await mergePersonalDuplicates(tx, {
          userId: actor.id,
          fingerprintDigest: digest,
          at: now,
          pending: { trackedWorkspaceId: created.id, checkout },
        });
      }
      const target = await resolveRedirect(tx, created.id);
      return loadCloudProjectManifest(tx, target?.id ?? created.id);
    },
    'Another change to this project is in progress',
    { uniqueViolationRetries: 1 },
  );
}

/**
 * The manifest of a project the caller may use. A Personal project that
 * redirects answers 409 `project_redirected` with the project to use.
 */
export async function getCloudProjectManifest(
  actor: { id: number },
  projectExternalId: string,
): Promise<CloudProjectManifest> {
  return prisma.$transaction(
    async (tx) => {
      if (!isUuid(projectExternalId)) throw trackedWorkspaceNotFound();
      const personal = await tx.trackedWorkspace.findFirst({
        where: {
          externalId: projectExternalId,
          ownerType: 'USER',
          ownerUserId: actor.id,
        },
        select: { id: true },
      });
      if (personal !== null) {
        const project = await ownPersonalProject(tx, actor, projectExternalId);
        return loadCloudProjectManifest(tx, project.id);
      }
      const access = await resolveTrackedWorkspaceAccess(
        actor,
        projectExternalId,
        'READ_ACTIVITY',
        tx,
      );
      if (!access.ok) throw trackedWorkspaceNotFound();
      return loadCloudProjectManifest(tx, access.workspace.id);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

function manifestContent(manifest: CloudProjectManifest): string {
  return JSON.stringify({ ...manifest, revision: 0 });
}

/**
 * Replace a Personal project's manifest, compare-and-set on its revision. An
 * organization project's repositories stay with the organization. A replay
 * that changes nothing answers the current manifest without a new revision.
 */
export async function updateCloudProjectManifest(
  actor: { id: number },
  projectExternalId: string,
  body: unknown,
): Promise<CloudProjectManifest> {
  const request = parseBody(
    CloudProjectManifestUpdateRequestSchema,
    body,
    'Invalid project manifest',
  );
  return runSerializableWrite(async (tx) => {
    if (!isUuid(projectExternalId)) throw trackedWorkspaceNotFound();
    const personal = await tx.trackedWorkspace.findFirst({
      where: {
        externalId: projectExternalId,
        ownerType: 'USER',
        ownerUserId: actor.id,
      },
      select: { id: true },
    });
    if (personal === null) {
      const access = await resolveTrackedWorkspaceAccess(
        actor,
        projectExternalId,
        'READ_ACTIVITY',
        tx,
      );
      if (!access.ok) throw trackedWorkspaceNotFound();
      throw new TrackedWorkspaceServiceError(
        409,
        'The organization manages this project’s repositories',
        'manifest_read_only',
      );
    }
    const project = await ownPersonalProject(tx, actor, projectExternalId);
    if (project.state !== 'ACTIVE')
      throw conflict('Restore the project before changing it');
    if (project.revision !== request.baseRevision)
      throw conflict('The project changed since you last loaded it');
    const before = await loadCloudProjectManifest(tx, project.id);
    if (before.topology !== request.topology)
      throw invalid('A project keeps its topology');
    const now = new Date();
    const written = await writeProjectRepositories(
      tx,
      project.id,
      repositoryEntries(request.repositories),
      now,
    );
    await refreshFingerprintDigest(tx, project.id);
    await tx.trackedWorkspace.update({
      where: { id: project.id },
      data: {
        name: request.name,
        repoListSource: repoListSourceColumn(request.repoListSource),
        portableConfig: portableConfigValue(request.portableConfig),
      },
    });
    const after = await loadCloudProjectManifest(tx, project.id);
    if (manifestContent(after) === manifestContent(before)) return before;
    const updated = await tx.trackedWorkspace.update({
      where: { id: project.id },
      data: { revision: { increment: 1 } },
      select: { revision: true },
    });
    await writeAudit(tx, {
      organizationId: null,
      trackedWorkspaceId: project.id,
      actorUserId: actor.id,
      eventType: 'DEFINITION_UPDATED',
      changedFields: ['name', 'repositories'],
    });
    if (after.name !== before.name) {
      await recordProjectLifecycleEvent(tx, {
        trackedWorkspaceId: project.id,
        audienceUserId: null,
        event: {
          type: 'renamed',
          projectId: project.externalId,
          name: after.name,
          manifestRevision: updated.revision,
          at: now.toISOString(),
        },
      });
    }
    for (const change of written.remoteChanges) {
      await recordProjectLifecycleEvent(tx, {
        trackedWorkspaceId: project.id,
        audienceUserId: null,
        event: {
          type: 'repository_remote_changed',
          projectId: project.externalId,
          repositoryId: change.repositoryId,
          previousRemoteKey: change.previousRemoteKey,
          remoteKey: change.remoteKey,
          at: now.toISOString(),
        },
      });
    }
    return { ...after, revision: updated.revision };
  }, 'Another change to this project is in progress');
}

async function ownInstance(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  instanceExternalId: string,
): Promise<{
  id: number;
  externalId: string;
  deviceId: string;
  state: 'CLAIMED' | 'READY' | 'DETACHED' | 'ACCESS_REVOKED';
  selectedRepositoryIds: string[];
  dismissedRepositoryIds: string[];
  selectionRevision: number;
  trackedWorkspace: {
    id: number;
    externalId: string;
    redirectToId: number | null;
  };
}> {
  if (!isUuid(instanceExternalId)) throw trackedWorkspaceNotFound();
  const instance = await tx.workspaceInstance.findFirst({
    where: { externalId: instanceExternalId, actorUserId: actor.id },
    select: {
      id: true,
      externalId: true,
      deviceId: true,
      state: true,
      selectedRepositoryIds: true,
      dismissedRepositoryIds: true,
      selectionRevision: true,
      trackedWorkspace: {
        select: { id: true, externalId: true, redirectToId: true },
      },
    },
  });
  if (instance === null) throw trackedWorkspaceNotFound();
  return instance;
}

async function liveRepositoryIds(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<Set<string>> {
  const rows = await tx.trackedWorkspaceRepository.findMany({
    where: { trackedWorkspaceId, removedAt: null },
    select: { externalId: true },
  });
  return new Set(rows.map((row) => row.externalId));
}

export async function getInstanceRepositorySelection(
  actor: { id: number },
  instanceExternalId: string,
): Promise<CloudProjectInstanceSelection> {
  return prisma.$transaction(
    async (tx) => {
      const instance = await ownInstance(tx, actor, instanceExternalId);
      const live = await liveRepositoryIds(tx, instance.trackedWorkspace.id);
      return {
        instanceId: instance.externalId,
        projectId: instance.trackedWorkspace.externalId,
        deviceId: instance.deviceId,
        revision: instance.selectionRevision,
        selectedRepositoryIds: instance.selectedRepositoryIds.filter((id) =>
          live.has(id),
        ),
        dismissedRepositoryIds: instance.dismissedRepositoryIds.filter((id) =>
          live.has(id),
        ),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/**
 * The caller's live Personal cloud projects (CAN-5192), most recently updated
 * first, each with this device installation's setup of it when one is not
 * detached, so a new device can offer the ones it does not have yet.
 */
export async function listPersonalCloudProjects(
  actor: { id: number },
  device: { deviceId: string; installationGeneration: number },
): Promise<CloudProjectList> {
  return prisma.$transaction(
    (tx) => listPersonalCloudProjectsIn(tx, actor, device),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

async function listPersonalCloudProjectsIn(
  tx: Prisma.TransactionClient,
  actor: { id: number },
  device: { deviceId: string; installationGeneration: number },
): Promise<CloudProjectList> {
  const rows = await tx.trackedWorkspace.findMany({
    where: {
      ownerType: 'USER',
      ownerUserId: actor.id,
      state: 'ACTIVE',
      purpose: 'PROJECT',
      redirectToId: null,
    },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    take: CLOUD_PROJECT_LIST_MAX,
    select: {
      id: true,
      externalId: true,
      name: true,
      kind: true,
      topology: true,
      updatedAt: true,
      _count: { select: { repositories: { where: { removedAt: null } } } },
      instances: {
        where: {
          actorUserId: actor.id,
          deviceId: device.deviceId,
          installationGeneration: device.installationGeneration,
          state: { in: ['CLAIMED', 'READY'] },
        },
        select: {
          externalId: true,
          state: true,
          selectedRepositoryIds: true,
          dismissedRepositoryIds: true,
        },
        take: 1,
      },
    },
  });
  // An instance's lists keep repositories the project has since removed;
  // `repositoryCount` counts only live ones, so both lists name only those.
  const bound = rows
    .filter((row) => row.instances.length > 0)
    .map((row) => row.id);
  const live = new Map<number, Set<string>>();
  if (bound.length > 0)
    for (const repository of await tx.trackedWorkspaceRepository.findMany({
      where: { trackedWorkspaceId: { in: bound }, removedAt: null },
      select: { trackedWorkspaceId: true, externalId: true },
    })) {
      const ids = live.get(repository.trackedWorkspaceId) ?? new Set<string>();
      ids.add(repository.externalId);
      live.set(repository.trackedWorkspaceId, ids);
    }
  return {
    projects: rows.map((row) => {
      const instance = row.instances[0];
      const listed = (id: string): boolean =>
        live.get(row.id)?.has(id) ?? false;
      return {
        projectId: row.externalId,
        name: row.name,
        kind: row.kind === 'COWORK' ? 'cowork' : 'code',
        topology:
          row.topology === 'MULTI_REPO' || row._count.repositories > 1
            ? 'multi_repo'
            : 'single_repo',
        repositoryCount: Math.min(row._count.repositories, 100),
        updatedAt: row.updatedAt.toISOString(),
        instance:
          instance === undefined ||
          (instance.state !== 'CLAIMED' && instance.state !== 'READY')
            ? null
            : {
                instanceId: instance.externalId,
                state: instance.state,
                selectedRepositoryIds:
                  instance.selectedRepositoryIds.filter(listed),
                dismissedRepositoryIds:
                  instance.dismissedRepositoryIds.filter(listed),
              },
      };
    }),
  };
}

/**
 * Record which manifest repositories this device cloned and which it
 * declined (D9), compare-and-set on the selection revision. Repositories the
 * project no longer lists are dropped; ones it never listed are refused.
 */
export async function updateInstanceRepositorySelection(
  actor: { id: number },
  instanceExternalId: string,
  body: unknown,
): Promise<CloudProjectInstanceSelection> {
  const request = parseBody(
    CloudProjectInstanceSelectionSchema,
    body,
    'Invalid repository selection',
  );
  return runSerializableWrite(async (tx) => {
    const instance = await ownInstance(tx, actor, instanceExternalId);
    if (
      request.instanceId !== instance.externalId ||
      request.deviceId !== instance.deviceId
    )
      throw invalid('The selection names another device setup');
    await refuseRedirected(tx, instance.trackedWorkspace);
    if (request.projectId !== instance.trackedWorkspace.externalId)
      throw invalid('The selection names another project');
    if (instance.state === 'DETACHED' || instance.state === 'ACCESS_REVOKED')
      throw conflict('This device setup was detached');
    if (instance.selectionRevision !== request.revision)
      throw conflict('The selection changed since you last loaded it');
    const known = await tx.trackedWorkspaceRepository.findMany({
      where: { trackedWorkspaceId: instance.trackedWorkspace.id },
      select: { externalId: true, removedAt: true },
    });
    const live = new Set(
      known
        .filter((row) => row.removedAt === null)
        .map((row) => row.externalId),
    );
    const all = new Set(known.map((row) => row.externalId));
    const named = [
      ...request.selectedRepositoryIds,
      ...request.dismissedRepositoryIds,
    ];
    if (named.some((id) => !all.has(id)))
      throw invalid('The selection names a repository outside the project');
    const updated = await tx.workspaceInstance.update({
      where: { id: instance.id },
      data: {
        selectedRepositoryIds: request.selectedRepositoryIds.filter((id) =>
          live.has(id),
        ),
        dismissedRepositoryIds: request.dismissedRepositoryIds.filter((id) =>
          live.has(id),
        ),
        selectionRevision: { increment: 1 },
      },
      select: {
        selectedRepositoryIds: true,
        dismissedRepositoryIds: true,
        selectionRevision: true,
      },
    });
    return {
      instanceId: instance.externalId,
      projectId: instance.trackedWorkspace.externalId,
      deviceId: instance.deviceId,
      revision: updated.selectionRevision,
      selectedRepositoryIds: updated.selectedRepositoryIds,
      dismissedRepositoryIds: updated.dismissedRepositoryIds,
    };
  }, 'Another change to this device setup is in progress');
}

/**
 * A project's lifecycle events the caller may read, after `after` (from the
 * first event when null). A Personal project's owner reads them in every
 * state, so a device bound to a merged, moved or deleted project still
 * learns where it went; an organization project's are read with its
 * activity access. A cursor this project's feed never gave out is refused.
 */
export async function listCloudProjectEvents(
  actor: { id: number },
  projectExternalId: string,
  after: CloudProjectEventCursor | null,
  limit?: number,
): Promise<CloudProjectLifecycleEventsPage> {
  if (!isUuid(projectExternalId)) throw trackedWorkspaceNotFound();
  return prisma.$transaction(
    async (tx) => {
      const personal = await tx.trackedWorkspace.findFirst({
        where: {
          externalId: projectExternalId,
          ownerType: 'USER',
          ownerUserId: actor.id,
        },
        select: { id: true },
      });
      let trackedWorkspaceId = personal?.id;
      if (trackedWorkspaceId === undefined) {
        const access = await resolveTrackedWorkspaceAccess(
          actor,
          projectExternalId,
          'READ_ACTIVITY',
          tx,
        );
        if (!access.ok) throw trackedWorkspaceNotFound();
        trackedWorkspaceId = access.workspace.id;
      }
      const project = await tx.trackedWorkspace.findUniqueOrThrow({
        where: { id: trackedWorkspaceId },
        select: { externalId: true, lifecycleEventSeq: true },
      });
      if (
        after !== null &&
        (after.projectId !== project.externalId ||
          after.seq > project.lifecycleEventSeq)
      )
        throw new TrackedWorkspaceServiceError(
          400,
          'Invalid event cursor',
          'invalid_cursor',
        );
      return readProjectLifecycleEvents(tx, {
        trackedWorkspaceId,
        projectExternalId: project.externalId,
        viewerUserId: actor.id,
        afterSeq: after?.seq ?? 0,
        ...(limit === undefined ? {} : { limit }),
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

interface LifecycleStep {
  from: 'ACTIVE' | 'ARCHIVED' | null;
  data: Prisma.TrackedWorkspaceUpdateInput;
  audit: 'LIFECYCLE_ARCHIVE' | 'LIFECYCLE_RESTORE' | 'LIFECYCLE_DELETE';
  event: 'archived' | 'restored' | 'deleted';
}

function lifecycleStep(
  action: 'archive' | 'restore' | 'delete',
  now: Date,
): LifecycleStep {
  switch (action) {
    case 'archive':
      return {
        from: 'ACTIVE',
        data: { state: 'ARCHIVED', archivedAt: now },
        audit: 'LIFECYCLE_ARCHIVE',
        event: 'archived',
      };
    case 'restore':
      return {
        from: 'ARCHIVED',
        data: { state: 'ACTIVE', archivedAt: null },
        audit: 'LIFECYCLE_RESTORE',
        event: 'restored',
      };
    case 'delete':
      return {
        from: null,
        data: { state: 'DELETED', deletedAt: now },
        audit: 'LIFECYCLE_DELETE',
        event: 'deleted',
      };
  }
}

const LIFECYCLE_STATE: Record<
  'ACTIVE' | 'ARCHIVED' | 'DELETED',
  CloudProjectLifecycleResponse['state']
> = { ACTIVE: 'active', ARCHIVED: 'archived', DELETED: 'deleted' };

/**
 * Archive, restore or delete one of the caller's Personal projects. Deleting
 * removes it for every device (unbinding one device is the instance detach);
 * the project's memory scopes are kept as orphans for 180 days.
 */
export async function applyPersonalProjectLifecycle(
  actor: { id: number },
  projectExternalId: string,
  body: unknown,
): Promise<CloudProjectLifecycleResponse> {
  const request = parseBody(
    CloudProjectLifecycleRequestSchema,
    body,
    'Invalid lifecycle request',
  );
  return runSerializableWrite(async (tx) => {
    const project = await ownPersonalProject(tx, actor, projectExternalId);
    if (project.purpose !== 'PROJECT') throw trackedWorkspaceNotFound();
    if (project.revision !== request.revision)
      throw conflict('The project changed since you last loaded it');
    const now = new Date();
    const step = lifecycleStep(request.action, now);
    if (step.from !== null && project.state !== step.from)
      throw conflict('The project is not in a state that allows this');
    const updated = await tx.trackedWorkspace.update({
      where: { id: project.id },
      data: { ...step.data, revision: { increment: 1 } },
      select: { state: true, revision: true },
    });
    await writeAudit(tx, {
      organizationId: null,
      trackedWorkspaceId: project.id,
      actorUserId: actor.id,
      eventType: step.audit,
      changedFields: ['state'],
    });
    await recordProjectLifecycleEvent(tx, {
      trackedWorkspaceId: project.id,
      audienceUserId: null,
      event: {
        type: step.event,
        projectId: project.externalId,
        at: now.toISOString(),
      },
    });
    if (request.action === 'delete') await orphanProjectMemory(tx, project.id);
    return {
      projectId: project.externalId,
      state: LIFECYCLE_STATE[updated.state],
      revision: updated.revision,
    };
  }, 'Another change to this project is in progress');
}
