import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import {
  ShareOperationError,
  ShareStageError,
  toShareOperationResult,
  withShareStage,
} from '../sharing/share-operation-result';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  asyncRemovalCheck,
  remoteBridgeRemovalCheck,
} from '../remote-control/host/removal-authorization';
import {
  CatalogPackageAnalysisCancelParamsSchema,
  CatalogPackageAnalysisCommitParamsSchema,
  type CatalogCollectionSharedListResult,
  type CatalogCollectionSharedWriteResult,
} from '@canopy/protocol/canopy-core';
import type {
  SharedCollectionDetail,
  SharedCollectionPublicShareInfo,
  SharedCollectionSummary,
} from '@canopy/protocol/collections';
import type { PinnedShareablePluginRef } from '@canopy/protocol/plugins';
import {
  CollectionSharedDaemonError,
  CollectionSharedOutageError,
  daemonCollectionShared,
} from '../lib/daemon-collection-shared-route';
import {
  cancelPackageAnalysisInDaemon,
  commitPackageAnalysisInDaemon,
} from '../lib/daemon-package-analysis-route';
import { packageShareFailure } from '../lib/daemon-package-analysis-error';
import { sendToWebContents } from '../lib/web-contents-send';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import type {
  ApplyCollectionUpdateRequest,
  DuplicateLocalCollectionRequest,
  AnalyzeCollectionCapabilityPackageRequest,
  CommitCollectionCapabilityPackageRequest,
  CollectionConfig,
  CreateSharedCollectionRequest,
  DeleteSharedCollectionRequest,
  InstallCollectionCapabilityPackageRequest,
  ListSharedCollectionsRequest,
  SharedCollectionImportReadiness,
  UpdateSharedCollectionRequest,
  CollectionsAPI,
} from '@canopy/desktop-shared/types/collections';
import { BrowserWindow } from 'electron';
import {
  assertCanopyCloudCapability,
  CanopyCloudClientError,
} from '../canopy-cloud/client';
import { registerIpcHandler } from '../ipc/register';
import {
  applyCollectionSharedUpdateOnDaemon,
  duplicateCollectionOnDaemon,
  installCollectionPackageOnDaemon,
} from '../canopy-runtime/daemon-collection-entry-route';
import {
  clearCollectionRemoteMetadataByRemoteId,
  deleteCollectionConfig,
  readCollectionConfig,
  readCollectionIndex,
  saveCollectionConfig,
  rollbackNewCollectionInstall,
  writeCollectionRemoteMetadata,
} from './collection-store';
import {
  assertSharedCollectionAccess,
  assertSharedCollectionCreate,
  assertSharedCollectionUpdate,
  createSharedCollection,
  deleteSharedCollection,
  fetchSharedCollectionPage,
  getCollectionPackage,
  getCollectionPackageBlob,
  getSharedCollection,
  getPublicCollectionPackage,
  getPublicCollectionPackageBlob,
  publishCollectionPublicShare,
  readSharedCollection,
  revokeCollectionPublicShare,
  listSharedCollections,
  updateSharedCollection,
  type SharedCollectionDetailRead,
  type SharedCollectionPageFetch,
} from './canopy-server-client';
import {
  evaluatePipelinePackageRequirements,
  probePipelinePackageRequirement,
  type PipelinePackageRequirementProbe,
} from '../pipelines/pipeline-package-service';
import {
  analyzeSubjectPackageOnDaemon,
  beginSubjectPackageAnalysis,
} from '../pipelines/subject-package-analysis';
import { serializeSharedCollectionForHash } from '@canopy/protocol/collections';
import { installSubjectCapabilityPackage } from '../skills/skill-package-install';
import { runSkillMutation } from '../skills/skill-mutations';
import { assertStoredSkillContext } from '../skills/skill-install-context';
import { getSkillDir, getSourceDir } from '../skills/paths';
import { lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { mcpServerStatusLookups } from '../mcp/connection-status';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';

const COLLECTIONS_CAPABILITY = 'collections-crud-v1';

async function pathRemains(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return !(
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    );
  }
}

async function assertCollectionsSupported(): Promise<void> {
  await assertCanopyCloudCapability(COLLECTIONS_CAPABILITY);
}

async function listedAsSkill(name: string): Promise<boolean> {
  if (name.startsWith('.')) return false;
  const source = getSourceDir('custom:app');
  try {
    const entry = (await readdir(source, { withFileTypes: true })).find(
      (candidate) => candidate.name === name,
    );
    if (!entry?.isDirectory()) return false;
    await stat(join(source, name, 'SKILL.md'));
    return true;
  } catch {
    return false;
  }
}

export async function resolveCollectionMcpRequirements(
  requirements: readonly PipelinePackageEnvironmentRequirement[],
  options: {
    readonly signal?: AbortSignal;
    readonly catalogIdOnly?: boolean;
  } = {},
): Promise<{
  mcpServerRefs: Array<{ serverId: string; configId: string }>;
  unmetRequirements: PipelinePackageEnvironmentRequirement[];
}> {
  const mcpServerRefs = new Map<
    string,
    { serverId: string; configId: string }
  >();
  const unmetRequirements: PipelinePackageEnvironmentRequirement[] = [];
  const lookups = mcpServerStatusLookups(options.signal);
  for (const requirement of requirements) {
    if (requirement.kind !== 'mcp') continue;
    const status =
      (await lookups.byCatalogId(requirement.displayName)) ??
      (options.catalogIdOnly
        ? null
        : await lookups.byName(requirement.displayName));
    const config = status?.configs[0];
    if (!status || !config) {
      unmetRequirements.push(requirement);
      continue;
    }
    mcpServerRefs.set(`${status.serverId}/${config.configId}`, {
      serverId: status.serverId,
      configId: config.configId,
    });
  }
  return {
    mcpServerRefs: Array.from(mcpServerRefs.values()),
    unmetRequirements,
  };
}

export async function inspectSharedCollectionImport(
  collectionId: string,
  dependencies: {
    getCollection: typeof getSharedCollection;
    probeRequirement: PipelinePackageRequirementProbe;
    mcpReadSignal?: AbortSignal;
  } = {
    getCollection: getSharedCollection,
    probeRequirement: probePipelinePackageRequirement,
  },
): Promise<SharedCollectionImportReadiness> {
  const collection = await dependencies.getCollection(collectionId);
  const readiness = collection.package
    ? await evaluatePipelinePackageRequirements(
        collection.package.environmentRequirements,
        dependencies.probeRequirement,
        { mcpReadSignal: dependencies.mcpReadSignal },
      )
    : null;
  return { collection, requirements: readiness?.requirements ?? [] };
}

export async function saveCollectionForCaller(
  collection: Partial<CollectionConfig> & { name: string },
): Promise<Awaited<ReturnType<CollectionsAPI['saveCollection']>>> {
  if (collection.id || !collection.sharedSource)
    return saveCollectionConfig(collection);
  let prepared: CollectionConfig | undefined;
  try {
    return await saveCollectionConfig(collection, (value) => {
      prepared = value;
    });
  } catch (error) {
    if (prepared) {
      try {
        await rollbackNewCollectionInstall(prepared);
      } catch (rollbackError) {
        throw new Error(
          `${error instanceof Error ? error.message : 'Install failed'}; rollback was incomplete: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    throw error;
  }
}

const LINK_FAILED = 'Failed to store Collection share link.';
const LINK_FAILED_CODE = 'core.catalog.collection.shared.linkFailed';
const SAVED_UNREADABLE =
  'The shared Collection was saved, but it is too large to load. Reload to see it.';

function sharedError(error: unknown): unknown {
  if (!(error instanceof CollectionSharedDaemonError)) return error;
  const { kind, message, details } = error.payload;
  const detail =
    typeof details === 'object' && details !== null && !Array.isArray(details)
      ? details
      : undefined;
  const text = (key: string): string | undefined => {
    const value = detail?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  const status = detail?.['httpStatus'];
  const retryAfterMs = detail?.['retryAfterMs'];
  if (typeof status === 'number')
    return new CanopyCloudClientError(
      'http-error',
      message,
      status,
      text('serverCode'),
      undefined,
      detail?.['validatedServerError'] === true,
      typeof retryAfterMs === 'number' ? retryAfterMs : undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      text('serverReason'),
      text('requestId'),
      text('serverOrganizationId'),
    );
  if (kind === 'unauthenticated')
    return new CanopyCloudClientError('missing-api-key', message);
  if (kind === 'capability_unavailable')
    return new CanopyCloudClientError('unsupported-capability', message);
  if (kind === 'permission_denied')
    return new ShareOperationError('permission', message);
  if (kind === 'invalid_argument')
    return new ShareOperationError('unknown', message);
  return new CanopyCloudClientError('network-error', message);
}

const isLinkFailure = (error: unknown): boolean =>
  error instanceof CollectionSharedDaemonError &&
  error.payload.code === LINK_FAILED_CODE;

async function shared<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw sharedError(error);
  }
}

function noteLinks(inventoryChanged: boolean): void {
  if (inventoryChanged) notifyDesktopInventoryChanged(['collections']);
}

const readViaDaemon =
  (failClosed?: boolean): SharedCollectionDetailRead =>
  (collectionId, signal) =>
    shared(async () => {
      const routed = await daemonCollectionShared.get(
        { collectionId },
        () => readSharedCollection(collectionId, signal),
        undefined,
        failClosed,
      );
      return routed.routed
        ? (routed.result as SharedCollectionDetail)
        : routed.result;
    });

async function writtenDetail(
  result: CatalogCollectionSharedWriteResult,
  failClosed?: boolean,
): Promise<SharedCollectionDetail> {
  noteLinks(result.inventoryChanged);
  if (result.detailOmitted !== true)
    return result.collection as unknown as SharedCollectionDetail;
  let detail: SharedCollectionDetail;
  try {
    detail = await readViaDaemon(failClosed)(result.collection.id);
  } catch {
    throw new ShareOperationError('unknown', SAVED_UNREADABLE, 'finish');
  }
  const document: unknown = (detail as { collection?: unknown }).collection;
  if (
    typeof document !== 'object' ||
    document === null ||
    !Array.isArray((document as { items?: unknown }).items)
  )
    throw new ShareOperationError('unknown', SAVED_UNREADABLE, 'finish');
  return detail;
}

const pageViaDaemon =
  (failClosed?: boolean): SharedCollectionPageFetch =>
  (query, etag) =>
    shared(async () => {
      const routed = await daemonCollectionShared.list(
        { ...query, ...(etag ? { ifNoneMatch: etag } : {}) },
        () => fetchSharedCollectionPage(query, etag),
        undefined,
        failClosed,
      );
      if (!routed.routed) return routed.result;
      const page = routed.result as CatalogCollectionSharedListResult;
      if ('notModified' in page) return { status: 'not-modified' as const };
      return {
        status: 'fresh' as const,
        body: {
          collections: page.collections as unknown as SharedCollectionSummary[],
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        },
        etag: page.etag,
      };
    });

const windowCall = (event: { sender: { id: number } }): boolean =>
  !isRemoteBridgeSender(event.sender);

function outageFailure(error: unknown): unknown {
  const cause = error instanceof ShareStageError ? error.failureCause : error;
  return cause instanceof CollectionSharedOutageError
    ? new ShareOperationError('connection', cause.message, 'access')
    : error;
}

export async function listSharedCollectionsForCaller(
  request: ListSharedCollectionsRequest,
  failClosed?: boolean,
): Promise<Awaited<ReturnType<CollectionsAPI['listShared']>>> {
  await assertCollectionsSupported();
  return listSharedCollections(request, pageViaDaemon(failClosed), failClosed);
}

export async function getSharedCollectionForCaller(
  collectionId: string,
  failClosed?: boolean,
): Promise<Awaited<ReturnType<CollectionsAPI['getShared']>>> {
  await assertCollectionsSupported();
  return getSharedCollection(
    collectionId,
    undefined,
    readViaDaemon(failClosed),
  );
}

type ReviewedShareWrite<T extends CreateSharedCollectionRequest> = T & {
  pluginPins?: PinnedShareablePluginRef[];
};

async function withReviewedPins<T extends CreateSharedCollectionRequest>(
  request: T,
): Promise<ReviewedShareWrite<T>> {
  const { reviewedCollectionPluginPins } =
    await import('../plugins/workspace-template-authoring');
  return {
    ...request,
    pluginPins: await reviewedCollectionPluginPins(request.rawCollection),
  };
}

function shareWriteParams(
  request: ReviewedShareWrite<CreateSharedCollectionRequest>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({
      sourceCollectionId: request.sourceCollectionId,
      rawCollection: request.rawCollection,
      customSkills: request.customSkills,
      shareScope: request.shareScope,
      teamId: request.teamId,
      organizationId: request.organizationId,
      capabilityPackage: request.capabilityPackage,
      committedPackageUploadId: request.committedPackageUploadId,
      pluginPins: request.pluginPins,
    }).filter(([, value]) => value !== undefined),
  );
}

async function storeShareLink(
  sourceCollectionId: string,
  detail: SharedCollectionDetail,
): Promise<void> {
  if (
    !(await writeCollectionRemoteMetadata(sourceCollectionId, {
      accountId: detail.createdBy.id,
      remoteId: detail.id,
      contentHash: detail.contentHash,
      shareScope: detail.shareScope,
      sharedAt: detail.updatedAt,
    }))
  )
    throw new Error(LINK_FAILED);
}

async function createSharedCollectionInProcess(
  request: ReviewedShareWrite<CreateSharedCollectionRequest>,
): Promise<SharedCollectionDetail> {
  const detail = await createSharedCollection(request);
  if (request.sourceCollectionId) {
    try {
      await storeShareLink(request.sourceCollectionId, detail);
    } catch {
      await deleteSharedCollection({ collectionId: detail.id });
      throw new ShareOperationError('unknown', LINK_FAILED);
    }
  }
  return detail;
}

export function createSharedCollectionForCaller(
  unreviewed: CreateSharedCollectionRequest,
  failClosed?: boolean,
): ReturnType<CollectionsAPI['createShared']> {
  return toShareOperationResult(async () => {
    await withShareStage('access', assertCollectionsSupported);
    const request = await withReviewedPins(unreviewed);
    try {
      const routed = await daemonCollectionShared.create(
        shareWriteParams(request),
        () => createSharedCollectionInProcess(request),
        () =>
          withShareStage('access', () =>
            assertSharedCollectionCreate(request, readViaDaemon(failClosed)),
          ),
        failClosed,
      );
      if (!routed.routed) return routed.result;
      return await writtenDetail(
        routed.result as CatalogCollectionSharedWriteResult,
        failClosed,
      );
    } catch (error) {
      if (isLinkFailure(error))
        throw new ShareOperationError('unknown', LINK_FAILED);
      throw outageFailure(sharedError(error));
    }
  });
}

async function updateSharedCollectionInProcess(
  request: ReviewedShareWrite<UpdateSharedCollectionRequest>,
): Promise<SharedCollectionDetail> {
  const detail = await updateSharedCollection(request);
  const { sourceCollectionId } = request;
  if (sourceCollectionId) {
    await withShareStage('finish', () =>
      storeShareLink(sourceCollectionId, detail),
    );
  }
  return detail;
}

export function updateSharedCollectionForCaller(
  unreviewed: UpdateSharedCollectionRequest,
  failClosed?: boolean,
): ReturnType<CollectionsAPI['updateShared']> {
  return toShareOperationResult(async () => {
    await withShareStage('access', assertCollectionsSupported);
    const request = await withReviewedPins(unreviewed);
    try {
      const routed = await daemonCollectionShared.update(
        {
          ...shareWriteParams(request),
          collectionId: request.collectionId,
          ...(request.expectedContentHash
            ? { expectedContentHash: request.expectedContentHash }
            : {}),
        },
        () => updateSharedCollectionInProcess(request),
        () =>
          withShareStage('access', () =>
            assertSharedCollectionUpdate(request, readViaDaemon(failClosed)),
          ),
        failClosed,
      );
      if (!routed.routed) return routed.result;
      return await writtenDetail(
        routed.result as CatalogCollectionSharedWriteResult,
        failClosed,
      );
    } catch (error) {
      if (isLinkFailure(error))
        throw new ShareStageError('finish', new Error(LINK_FAILED));
      throw outageFailure(sharedError(error));
    }
  });
}

export async function deleteSharedCollectionForCaller(
  request: DeleteSharedCollectionRequest,
  failClosed?: boolean,
  assertCanRemove?: () => void,
): Promise<Awaited<ReturnType<CollectionsAPI['deleteShared']>>> {
  await assertCollectionsSupported();
  const routed = await shared(() =>
    daemonCollectionShared.delete(
      { collectionId: request.collectionId },
      async () => {
        await deleteSharedCollection(request, assertCanRemove);
        await clearCollectionRemoteMetadataByRemoteId(request.collectionId);
      },
      async () => {
        await assertSharedCollectionAccess(
          request.collectionId,
          readViaDaemon(failClosed),
        );
        assertCanRemove?.();
      },
      failClosed,
    ),
  );
  if (routed.routed)
    noteLinks(
      (routed.result as { inventoryChanged: boolean }).inventoryChanged,
    );
}

export async function publishCollectionPublicShareForCaller(
  collectionId: string,
  failClosed?: boolean,
): Promise<SharedCollectionPublicShareInfo> {
  await assertCollectionsSupported();
  const routed = await shared(() =>
    daemonCollectionShared.publishToPublic(
      { collectionId },
      () => publishCollectionPublicShare(collectionId),
      () =>
        assertSharedCollectionAccess(collectionId, readViaDaemon(failClosed)),
      failClosed,
    ),
  );
  return routed.routed
    ? (routed.result as { publicShare: SharedCollectionPublicShareInfo })
        .publicShare
    : routed.result;
}

export async function revokeCollectionPublicShareForCaller(
  collectionId: string,
  failClosed?: boolean,
): Promise<void> {
  await assertCollectionsSupported();
  await shared(() =>
    daemonCollectionShared.revokePublic(
      { collectionId },
      () => revokeCollectionPublicShare(collectionId),
      () =>
        assertSharedCollectionAccess(collectionId, readViaDaemon(failClosed)),
      failClosed,
    ),
  );
}

export class CollectionInstallConflictError extends Error {
  constructor(
    readonly reason: 'package' | 'share' | 'targetMissing' | 'targetRevision',
  ) {
    super('The shared collection or its install target changed.');
  }
}

export interface CollectionInstallGuard {
  expectedRevision?: string;
  checkpoint(): void;
  signal?: AbortSignal;
  deadlineAt?: number;
  shareCurrent(): Promise<void>;
  unmetOtherRequirements(
    requirements: PipelinePackageEnvironmentRequirement[],
  ): Promise<PipelinePackageEnvironmentRequirement[]>;
  validateAnswer(
    prepared: CollectionConfig,
    answer: {
      installedSkills: Array<{ name: string; localName: string }>;
      unmetRequirements: PipelinePackageEnvironmentRequirement[];
      uninstalledResourceLabels: string[];
      keptLocalFiles: string[];
    },
  ): void;
}

export async function installCollectionPackageForCaller(
  request: InstallCollectionCapabilityPackageRequest,
  guard?: CollectionInstallGuard,
): Promise<Awaited<ReturnType<CollectionsAPI['installCapabilityPackage']>>> {
  if (
    Boolean(request.localCollectionId) === Boolean(request.createCollection)
  ) {
    throw new Error(
      'Specify an existing collection or a new collection, exclusively.',
    );
  }
  if (
    request.createCollection &&
    (request.createCollection.sharedSource?.remoteId !== request.collectionId ||
      Boolean(request.createCollection.sharedSource.fromPublicShare) !==
        Boolean(request.fromPublicShare))
  )
    throw new Error('Collection install origin does not match the package.');
  guard?.checkpoint();
  const existing = request.localCollectionId
    ? await readCollectionConfig(
        request.localCollectionId,
        guard ? (): void => guard.checkpoint() : undefined,
        guard?.signal,
      )
    : undefined;
  if (request.localCollectionId && !existing) {
    if (guard) throw new CollectionInstallConflictError('targetMissing');
    throw new Error('Collection not found');
  }
  if (
    guard?.expectedRevision !== undefined &&
    existing?.collection.revision !== guard.expectedRevision
  )
    throw new CollectionInstallConflictError('targetRevision');
  guard?.checkpoint();
  const download = request.fromPublicShare
    ? await getPublicCollectionPackage(
        request.collectionId,
        request.packageRef.digest,
        guard?.signal,
      )
    : await getCollectionPackage(
        request.collectionId,
        request.packageRef.digest,
        guard?.signal,
      );
  if (guard && download.digest !== request.packageRef.digest)
    throw new CollectionInstallConflictError('package');
  guard?.checkpoint();
  const { mcpServerRefs, unmetRequirements } =
    await resolveCollectionMcpRequirements(
      download.manifest.environmentRequirements,
      guard?.signal ? { signal: guard.signal } : {},
    );
  if (guard)
    unmetRequirements.push(
      ...(await guard.unmetOtherRequirements(
        download.manifest.environmentRequirements.filter(
          (requirement) => requirement.kind !== 'mcp',
        ),
      )),
    );
  guard?.checkpoint();
  let ownedWrite: CollectionConfig | undefined;
  let ownedInitial: CollectionConfig | undefined;
  const mustBeGone: Array<{ path: string; label: string }> = [];
  try {
    const initial = request.createCollection
      ? await saveCollectionConfig(
          {
            name: request.createCollection.name,
            description: request.createCollection.description,
            sharedSource: request.createCollection.sharedSource,
            skills: [],
            plugins: [],
            mcpServers: [],
          },
          (value) => {
            ownedWrite = value;
          },
          guard
            ? {
                expectedRevision: undefined,
                assertCurrent: (): Promise<void> => {
                  guard.checkpoint();
                  return Promise.resolve();
                },
                beforeRename: (): Promise<void> => {
                  guard.checkpoint();
                  return Promise.resolve();
                },
                checkpoint: (): void => guard.checkpoint(),
                signal: guard.signal,
              }
            : undefined,
        )
      : existing?.collection;
    if (!initial) throw new Error('Collection not found');
    if (request.createCollection) {
      ownedWrite = initial;
      ownedInitial = initial;
    }
    const collection = { collection: initial };
    let savedCollection: CollectionConfig | undefined;
    let renamedRevision: string | undefined;
    let preparedRevision: string | undefined;
    const installed = await installSubjectCapabilityPackage({
      owner: { kind: 'collection', localId: initial.id },
      originExternalId: request.collectionId,
      packageRef: request.packageRef,
      download,
      serializeMaterialization: guard
        ? <T>(run: () => Promise<T>): Promise<T> =>
            runSkillMutation(async () => {
              try {
                return await run();
              } catch (error) {
                for (const { path, label } of mustBeGone)
                  if (await pathRemains(path))
                    throw new Error(
                      `${error instanceof Error ? error.message : 'Install failed'}; rollback was incomplete: ${label} remains`,
                    );
                throw error;
              }
            })
        : runSkillMutation,
      ...(guard
        ? {
            ...(guard.signal && { signal: guard.signal }),
            ...(guard.deadlineAt !== undefined && {
              deadlineAtMs: guard.deadlineAt,
            }),
            checkBeforeMaterialization: async (): Promise<void> => {
              guard.checkpoint();
              await guard.shareCurrent();
              guard.checkpoint();
            },
            onSkillFolderReserved: async (folder): Promise<void> => {
              const dir = getSkillDir('custom:app', folder.localName);
              if (folder.created) {
                mustBeGone.push({ path: dir, label: folder.localName });
                return;
              }
              const paths = new Set(
                folder.files.flatMap(({ path }) =>
                  path
                    .split('/')
                    .map((_, i, parts) => parts.slice(0, i + 1).join('/')),
                ),
              );
              for (const path of paths)
                if (!(await pathRemains(join(dir, path))))
                  mustBeGone.push({
                    path: join(dir, path),
                    label: `${folder.localName}/${path}`,
                  });
            },
          }
        : {}),
      fetchBlob: async (sha256) => {
        guard?.checkpoint();
        return request.fromPublicShare
          ? getPublicCollectionPackageBlob(
              request.collectionId,
              request.packageRef.digest,
              sha256,
              guard?.signal,
            )
          : getCollectionPackageBlob(
              request.collectionId,
              request.packageRef.digest,
              sha256,
              guard?.signal,
            );
      },
      finalizeInstall: async (result) => {
        guard?.checkpoint();
        if (guard) {
          const cancelled = (): boolean => {
            try {
              guard.checkpoint();
              return false;
            } catch {
              return true;
            }
          };
          for (const skill of result.installedSkills) {
            guard.checkpoint();
            if (!(await listedAsSkill(skill.localName)))
              throw new CollectionInstallConflictError('package');
            try {
              await assertStoredSkillContext(
                `custom:app/${skill.localName}`,
                undefined,
                cancelled,
                undefined,
                guard.signal,
              );
            } catch (error) {
              guard.checkpoint();
              if (
                error instanceof CanopyCloudClientError &&
                ![401, 403, 404].includes(error.status ?? 0)
              )
                throw error;
              throw new CollectionInstallConflictError('package');
            }
          }
          guard.checkpoint();
        }
        const skills = new Map(
          collection.collection.skills.map((skill) => [
            `${skill.sourceId}/${skill.skillName}`,
            skill,
          ]),
        );
        for (const skill of result.installedSkills) {
          skills.set(`custom:app/${skill.localName}`, {
            sourceId: 'custom:app',
            skillName: skill.localName,
          });
        }
        const nextCollection = {
          ...collection.collection,
          skills: Array.from(skills.values()),
          mcpServers: mcpServerRefs,
        };
        if (guard) {
          const kept = collection.collection.mcpServers;
          nextCollection.mcpServers = [
            ...kept,
            ...mcpServerRefs.filter(
              (ref) =>
                !kept.some(
                  (member) =>
                    member.serverId === ref.serverId &&
                    member.configId === ref.configId &&
                    member.owner?.type !== 'organization',
                ),
            ),
          ];
        }
        const saveGuard =
          guard && nextCollection.revision
            ? {
                expectedRevision: nextCollection.revision,
                assertCurrent: (): Promise<void> => {
                  guard.checkpoint();
                  return Promise.resolve();
                },
                beforeRename: (): Promise<void> => {
                  guard.checkpoint();
                  renamedRevision = preparedRevision;
                  return Promise.resolve();
                },
                checkpoint: (): void => guard.checkpoint(),
                signal: guard.signal,
                validatePrepared: (prepared: CollectionConfig): void =>
                  guard.validateAnswer(prepared, {
                    ...result,
                    unmetRequirements,
                  }),
              }
            : undefined;
        savedCollection = request.createCollection
          ? await saveCollectionConfig(
              nextCollection,
              (value) => {
                ownedWrite = value;
              },
              saveGuard,
            )
          : await saveCollectionConfig(
              nextCollection,
              (value) => {
                preparedRevision = value.revision;
              },
              saveGuard,
            );
        if (request.createCollection) ownedWrite = savedCollection;
        return undefined;
      },
      rollbackFinalization: async () => {
        if (request.createCollection && ownedWrite) {
          await rollbackNewCollectionInstall(ownedWrite, ownedInitial);
        } else if (savedCollection) {
          await saveCollectionConfig(collection.collection, undefined, {
            expectedRevision: savedCollection.revision,
          });
        } else if (renamedRevision) {
          const { id } = collection.collection;
          const stored = await readCollectionConfig(id);
          const listed = (
            await readCollectionIndex().catch(() => null)
          )?.collections.find((entry) => entry.id === id);
          if (listed === undefined)
            throw new Error("The Collection's restore could not be confirmed");
          if (
            stored?.collection.revision === renamedRevision ||
            listed.revision === renamedRevision
          )
            throw new Error('The Collection still holds the failed install');
        }
      },
    });
    if (!savedCollection) {
      throw new Error('Collection package install did not save the Collection');
    }
    return {
      ...installed,
      collection: savedCollection,
      mcpServerRefs,
      unmetRequirements,
    };
  } catch (error) {
    if (request.createCollection && ownedWrite) {
      try {
        await rollbackNewCollectionInstall(ownedWrite, ownedInitial);
      } catch (rollbackError) {
        throw new Error(
          `${error instanceof Error ? error.message : 'Install failed'}; rollback was incomplete: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    throw error;
  }
}

export function registerCollectionHandlers(): void {
  registerIpcHandler(
    COLLECTIONS_CHANNELS.DUPLICATE_COLLECTION,
    async (event, request: DuplicateLocalCollectionRequest) => {
      const { duplicateLocalCollection, CollectionUpdateError } =
        await import('./collection-mutations');
      return duplicateCollectionOnDaemon(
        request?.collectionId,
        () => duplicateLocalCollection(request),
        (code, message) => new CollectionUpdateError(code, message),
        { failClosed: windowCall(event) },
      );
    },
  );
  registerIpcHandler(
    COLLECTIONS_CHANNELS.APPLY_SHARED_UPDATE,
    async (event, request: ApplyCollectionUpdateRequest) => {
      const { applyCollectionUpdate, CollectionUpdateError } =
        await import('./collection-mutations');
      return applyCollectionSharedUpdateOnDaemon(
        request,
        () => applyCollectionUpdate(request),
        (code, message, partialResourceEffects) =>
          new CollectionUpdateError(code, message, partialResourceEffects),
        { failClosed: windowCall(event) },
      );
    },
  );

  registerIpcHandler(COLLECTIONS_CHANNELS.LOAD_INDEX, async () => {
    const index = await readCollectionIndex();
    return index.collections;
  });

  registerIpcHandler(
    COLLECTIONS_CHANNELS.LOAD_COLLECTION,
    async (_event, id: string) =>
      (await readCollectionConfig(id))?.collection ?? null,
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SAVE_COLLECTION,
    (_event, collection: Partial<CollectionConfig> & { name: string }) =>
      saveCollectionForCaller(collection),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.DELETE_COLLECTION,
    async (event, id: string) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      await deleteCollectionConfig(
        id,
        undefined,
        asyncRemovalCheck(assertCanRemove),
      );
    },
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_LIST,
    (event, request: ListSharedCollectionsRequest) =>
      listSharedCollectionsForCaller(request, windowCall(event)),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_GET,
    (event, collectionId: string) =>
      getSharedCollectionForCaller(collectionId, windowCall(event)),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_CREATE,
    (event, request: CreateSharedCollectionRequest) =>
      createSharedCollectionForCaller(request, windowCall(event)),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_UPDATE,
    (event, request: UpdateSharedCollectionRequest) =>
      updateSharedCollectionForCaller(request, windowCall(event)),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_DELETE,
    async (event, request: DeleteSharedCollectionRequest) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      await deleteSharedCollectionForCaller(
        request,
        windowCall(event),
        assertCanRemove,
      );
    },
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_PUBLIC_PUBLISH,
    (event, collectionId: string) =>
      publishCollectionPublicShareForCaller(collectionId, windowCall(event)),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_PUBLIC_REVOKE,
    (event, collectionId: string) =>
      revokeCollectionPublicShareForCaller(collectionId, windowCall(event)),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.PACKAGE_ANALYZE,
    async (_event, request: AnalyzeCollectionCapabilityPackageRequest) => {
      const order = beginSubjectPackageAnalysis();
      const collection = await readCollectionConfig(request.collectionId);
      if (!collection) throw new Error('Collection not found');
      return analyzeSubjectPackageOnDaemon({
        subject: { kind: 'collection', id: request.collectionId },
        order,
        rawContent: serializeSharedCollectionForHash(request.rawCollection),
        mode: 'package',
        selections: {
          collectionIds: [],
          skillRefs: collection.collection.skills,
          pluginRefs: collection.collection.plugins,
          mcpServerRefs: collection.collection.mcpServers,
        },
        dismissedInvocations: request.dismissedInvocations,
      });
    },
  );
  registerIpcHandler(
    COLLECTIONS_CHANNELS.PACKAGE_CANCEL_ANALYSIS,
    (_event, analysisId: unknown) => {
      if (
        typeof analysisId !== 'string' ||
        analysisId.trim().length === 0 ||
        !CatalogPackageAnalysisCancelParamsSchema.safeParse({ analysisId })
          .success
      ) {
        return Promise.reject(new Error('Invalid package analysis id.'));
      }
      return cancelPackageAnalysisInDaemon({ analysisId }).then(
        () => undefined,
      );
    },
  );
  registerIpcHandler(
    COLLECTIONS_CHANNELS.PACKAGE_COMMIT,
    (event, request: CommitCollectionCapabilityPackageRequest) =>
      toShareOperationResult(async () => {
        if (
          typeof request !== 'object' ||
          request === null ||
          Array.isArray(request)
        ) {
          throw new ShareOperationError(
            'unknown',
            'Invalid package commit request.',
            'prepare',
          );
        }
        const raw: Record<string, unknown> = { ...request };
        const parsed = CatalogPackageAnalysisCommitParamsSchema.safeParse({
          analysisId: raw['analysisId'],
          ...(raw['selectedOptionalResourceIds'] !== undefined
            ? {
                selectedOptionalResourceIds: raw['selectedOptionalResourceIds'],
              }
            : {}),
          requiredCapability: COLLECTIONS_CAPABILITY,
        });
        if (!parsed.success || parsed.data.analysisId.trim().length === 0) {
          throw new ShareOperationError(
            'unknown',
            'Invalid package commit request.',
            'prepare',
          );
        }
        const { analysisId, selectedOptionalResourceIds: rawOptional } =
          parsed.data;
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win && !win.isDestroyed()) {
          sendToWebContents(win.webContents, 'pipelines:package-progress', {
            stage: 'Preparing files…',
          });
        }
        try {
          return await commitPackageAnalysisInDaemon({
            analysisId,
            ...(rawOptional !== undefined
              ? { selectedOptionalResourceIds: [...rawOptional] }
              : {}),
            requiredCapability: COLLECTIONS_CAPABILITY,
          });
        } catch (error) {
          packageShareFailure(
            error,
            "The app's background service disconnected while uploading the package. The collection wasn't shared. Try again.",
          );
        }
      }, 'prepare'),
  );
  registerIpcHandler(
    COLLECTIONS_CHANNELS.PACKAGE_INSTALL,
    (event, request: InstallCollectionCapabilityPackageRequest) =>
      installCollectionPackageOnDaemon(
        request,
        () => installCollectionPackageForCaller(request),
        { failClosed: windowCall(event) },
      ),
  );
}
