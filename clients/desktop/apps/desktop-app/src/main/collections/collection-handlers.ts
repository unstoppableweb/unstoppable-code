import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import {
  ShareOperationError,
  ShareStageError,
  toShareOperationResult,
  withShareStage,
} from '../sharing/share-operation-result';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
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
import { CanopyOperationError } from '@canopy/core-runtime';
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
import { duplicateCollectionOnDaemon } from '../canopy-runtime/daemon-collection-entry-route';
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
  analyzeSubjectCapabilityPackage,
  evaluatePipelinePackageRequirements,
  probePipelinePackageRequirement,
  type PipelinePackageRequirementProbe,
} from '../pipelines/pipeline-package-service';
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

/** Whether `path` is still there; a stat that fails but not with ENOENT counts as there. */
async function pathRemains(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    // Read by field: Node's errors fail `instanceof Error` under Jest's realms.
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

/**
 * Whether the custom skill list reads `name`, by its own test
 * (skill-service.ts loadCustomSkills): a folder entry with exactly this
 * stored name, not hidden, a real folder, and a root SKILL.md. Comparing the
 * stored name catches a disk that finds the path under another case or
 * Unicode form, which entry.get's exact match won't.
 */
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

/**
 * A package's MCP requirements against this device's servers, over one index
 * read. A refused read throws, before the caller writes anything; an
 * unusable index or a missing server leaves the requirement unmet.
 */
export async function resolveCollectionMcpRequirements(
  requirements: readonly PipelinePackageEnvironmentRequirement[],
  options: {
    readonly signal?: AbortSignal;
    /** Exact server or catalog identity only, never the name heuristic. */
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

/*
 * The window's collection calls as owners, so App Advisor's collection
 * actions in Electron main make the same ones (CAN-6003).
 */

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

/*
 * Hosted sharing (CAN-9911 T04): each call goes to core-daemon, which makes
 * the hosted call under its own cloud account and changes the source
 * Collection's share link in its store in the same call. Main keeps every
 * authorization decision and runs it before the call is sent; it runs a call
 * in process only when the daemon could not take it before anything was
 * sent (see daemon-collection-shared-route), and then stores links through the
 * daemon's store as before.
 */

const LINK_FAILED = 'Failed to store Collection share link.';
const LINK_FAILED_CODE = 'core.catalog.collection.shared.linkFailed';
const SAVED_UNREADABLE =
  'The shared Collection was saved, but it is too large to load. Reload to see it.';

/**
 * The daemon's typed failures, as main's share classifier and callers know
 * them; an in-process failure passes unchanged.
 */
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

/** A share link the daemon changed: main's subscribers re-read Collections. */
function noteLinks(inventoryChanged: boolean): void {
  if (inventoryChanged) notifyDesktopInventoryChanged(['collections']);
}

/**
 * One share's detail, through the daemon when it takes the read; with
 * `failClosed` (a window's call), a daemon outage refuses (CAN-9913 7.11be).
 */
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

/**
 * A routed create/update's detail. A receipt (`detailOmitted`: the write
 * landed, but its reply was too large to keep the Collection document) is
 * never handed on as a detail: the share is read again, and when that read
 * fails too, or carries no Collection document either, the write is reported
 * landed (`finish`), not as a detail callers would hydrate from.
 */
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

/** One list page, through the daemon when it takes the read. */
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

/**
 * A window's share call (CAN-9913 7.11be): this computer's own windows fail
 * closed on a daemon outage; Remote Control bridge senders keep the
 * in-process fallback, as App Advisor's direct calls do.
 */
const windowCall = (event: { sender: { id: number } }): boolean =>
  !isRemoteBridgeSender(event.sender);

/**
 * A window's create/update the daemon couldn't take before anything was sent:
 * a retryable failure that published nothing, never the in-process write.
 */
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
  // Each policy keeps its own lane inventory, so a window's read never joins
  // a fallback read in flight, nor the reverse.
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

/** A share write as main sends it: the request plus main's own pins. */
type ReviewedShareWrite<T extends CreateSharedCollectionRequest> = T & {
  pluginPins?: PinnedShareablePluginRef[];
};

/**
 * CAN-10044 rule C1: the pins come from main's catalog for this write's own
 * document, and replace any `pluginPins` a renderer request carried.
 */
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

/** The write's params as the daemon takes them; nothing main-local but the source id. */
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

/** Stores a share's link on its source Collection, or throws. */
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

/** The in-process create: main's cloud client, links through the daemon's store. */
async function createSharedCollectionInProcess(
  request: ReviewedShareWrite<CreateSharedCollectionRequest>,
): Promise<SharedCollectionDetail> {
  const detail = await createSharedCollection(request);
  if (request.sourceCollectionId) {
    try {
      await storeShareLink(request.sourceCollectionId, detail);
    } catch {
      await deleteSharedCollection({ collectionId: detail.id });
      // The share was removed again, so nothing stayed published.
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
      // The daemon removed the share again, so nothing stayed published.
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
    // The update has landed; only storing its local link can fail here.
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
      // The update has landed; only storing its local link failed.
      if (isLinkFailure(error))
        throw new ShareStageError('finish', new Error(LINK_FAILED));
      throw outageFailure(sharedError(error));
    }
  });
}

export async function deleteSharedCollectionForCaller(
  request: DeleteSharedCollectionRequest,
  failClosed?: boolean,
): Promise<Awaited<ReturnType<CollectionsAPI['deleteShared']>>> {
  await assertCollectionsSupported();
  const routed = await shared(() =>
    daemonCollectionShared.delete(
      { collectionId: request.collectionId },
      async () => {
        await deleteSharedCollection(request);
        await clearCollectionRemoteMetadataByRemoteId(request.collectionId);
      },
      () =>
        assertSharedCollectionAccess(
          request.collectionId,
          readViaDaemon(failClosed),
        ),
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

/** Why a guarded install stopped before it wrote anything it keeps (CAN-4170 PR 4d). */
export class CollectionInstallConflictError extends Error {
  constructor(
    readonly reason: 'package' | 'share' | 'targetMissing' | 'targetRevision',
  ) {
    super('The shared collection or its install target changed.');
  }
}

/**
 * What `core.catalog.entry.import` mode install pins (CAN-4170 PR 4d); the IPC
 * and App Advisor callers pass none.
 */
export interface CollectionInstallGuard {
  /** The existing target's revision the caller read. */
  expectedRevision?: string;
  /** Throws to stop: before the download, each blob, the first write and the final save. */
  checkpoint(): void;
  /** Aborts the install's hosted reads, also before they are sent. */
  signal?: AbortSignal;
  /** The caller's deadline (epoch ms): sent with the package materialize. */
  deadlineAt?: number;
  /** Throws when the share moved since the caller read it; before materialization. */
  shareCurrent(): Promise<void>;
  /** Which of the package's non-MCP requirements this host doesn't meet. */
  unmetOtherRequirements(
    requirements: PipelinePackageEnvironmentRequirement[],
  ): Promise<PipelinePackageEnvironmentRequirement[]>;
  /** Throws to refuse the final save of `prepared` with the install's answer. */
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
  // The digest pins the package. Its pipelineContentHash covers the bytes
  // submitted at share time, not the share's canonical document, so it is
  // not compared with the share's content hash.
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
  // A cancel during the download is seen before anything is written.
  guard?.checkpoint();
  let ownedWrite: CollectionConfig | undefined;
  let ownedInitial: CollectionConfig | undefined;
  // What a failed guarded install must leave absent: each skill folder it
  // made, and in a reused folder each packaged path that was missing.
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
                // Under the store lock, just before the first write.
                assertCurrent: (): Promise<void> => {
                  guard.checkpoint();
                  return Promise.resolve();
                },
                // And once the file is staged, before each rename.
                beforeRename: (): Promise<void> => {
                  guard.checkpoint();
                  return Promise.resolve();
                },
                // Before each of the save's hosted reads and its index read.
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
    // The revision the final save prepared, once its config reached rename.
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
                // The installer rolls back inside `run`, and drops failed
                // removals. Still under the skill lock, so no other writer
                // has made these paths since: confirm each is gone.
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
              // In the daemon's publish gate, after its write turn and hosted
              // lookups and before any file is copied (CAN-9911), within
              // PR-C's check budget.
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
        // The answer counts each installed skill as resolved; entry.get does
        // only if (1) loadSkills succeeds, (2) the custom list reads the folder,
        // (3) the context filter keeps it and (4) its name matches exactly.
        // listedAsSkill covers 2 and 4; the context check covers 3. The
        // installer rolls back a refusal.
        if (guard) {
          // A cancel starts no further read: each skill's checks, the hosted
          // read inside the context check, and the final save's.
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
              // A cloud outage is retryable (remoteUnavailable); a denial isn't.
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
        // A guarded install keeps an existing target's MCP members and adds
        // the servers it matched.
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
                    // Matched refs are local. An organization's ref resolves
                    // through another connection (plugin-resolver), so both stay.
                    member.owner?.type !== 'organization',
                ),
            ),
          ];
        }
        // The guarded save keeps the implicit read-revision guard.
        const saveGuard =
          guard && nextCollection.revision
            ? {
                expectedRevision: nextCollection.revision,
                // Under the store lock, just before the write.
                assertCurrent: (): Promise<void> => {
                  guard.checkpoint();
                  return Promise.resolve();
                },
                // And once the file is staged, before each rename.
                beforeRename: (): Promise<void> => {
                  guard.checkpoint();
                  renamedRevision = preparedRevision;
                  return Promise.resolve();
                },
                // Before each of the save's hosted reads and its index read.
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
          // The store restores the target when a later write fails, and that
          // restore can fail too.
          const { id } = collection.collection;
          const stored = await readCollectionConfig(id);
          // A listing that can't be read, or that hides the target (another
          // context), leaves the restore unconfirmed.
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
      // CAN-9911 L5: the daemon owns the duplicate; main only when declined.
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
    async (_event, request: ApplyCollectionUpdateRequest) => {
      const { applyCollectionUpdate } = await import('./collection-mutations');
      return applyCollectionUpdate(request);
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
    async (_event, id: string) => deleteCollectionConfig(id),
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
    (event, request: DeleteSharedCollectionRequest) =>
      deleteSharedCollectionForCaller(request, windowCall(event)),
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
      const collection = await readCollectionConfig(request.collectionId);
      if (!collection) throw new Error('Collection not found');
      return analyzeSubjectCapabilityPackage({
        rawContent: serializeSharedCollectionForHash(request.rawCollection),
        scopeKey: `collection:${request.collectionId}`,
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
        // The protocol schema bounds every field the daemon would refuse, so
        // a local refusal never reaches progress, the daemon session, or the
        // uncertain-publish classification below.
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
          if (
            error instanceof CanopyOperationError &&
            !error.payload.code?.startsWith('core.catalog.packageAnalysis.')
          ) {
            if (error.payload.kind === 'capability_unavailable') {
              throw new ShareOperationError(
                'unavailable',
                error.message,
                'prepare',
              );
            }
            // Only a request the transport handed off can have reached
            // Cloud; the route marks that case `writeSent` and keeps the
            // package upload's uncertainty in its details. The collection
            // itself is created or updated only after this receipt returns,
            // so even then nothing was shared: the commit stage is
            // not-committed and retryable. Anything else was refused locally
            // and is a prepare failure.
            const { details } = error.payload;
            const lostAfterDispatch =
              typeof details === 'object' &&
              details !== null &&
              !Array.isArray(details) &&
              details['writeSent'] === true;
            if (lostAfterDispatch) {
              throw new ShareOperationError(
                'connection',
                "The app's background service disconnected while uploading the package. The collection wasn't shared. Try again.",
                'commit',
              );
            }
            throw new ShareOperationError(
              'connection',
              error.message,
              'prepare',
            );
          }
          throw error;
        }
      }, 'prepare'),
  );
  registerIpcHandler(
    COLLECTIONS_CHANNELS.IMPORT_READINESS,
    async (_event, collectionId: string) => {
      await assertCollectionsSupported();
      return inspectSharedCollectionImport(collectionId);
    },
  );
  registerIpcHandler(
    COLLECTIONS_CHANNELS.PACKAGE_INSTALL,
    (_event, request: InstallCollectionCapabilityPackageRequest) =>
      installCollectionPackageForCaller(request),
  );
}
