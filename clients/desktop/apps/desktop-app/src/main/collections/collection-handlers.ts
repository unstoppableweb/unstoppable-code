import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import {
  ShareOperationError,
  toShareOperationResult,
  withShareStage,
} from '../sharing/share-operation-result';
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
  clearCollectionRemoteMetadataByRemoteId,
  deleteCollectionConfig,
  readCollectionConfig,
  readCollectionIndex,
  saveCollectionConfig,
  rollbackNewCollectionInstall,
  writeCollectionRemoteMetadata,
} from './collection-store';
import {
  createSharedCollection,
  deleteSharedCollection,
  getCollectionPackage,
  getCollectionPackageBlob,
  getSharedCollection,
  getPublicCollectionPackage,
  getPublicCollectionPackageBlob,
  publishCollectionPublicShare,
  revokeCollectionPublicShare,
  listSharedCollections,
  updateSharedCollection,
} from './canopy-server-client';
import {
  analyzeSubjectCapabilityPackage,
  cancelPackageAnalysis,
  createSubjectCapabilityPackage,
  evaluatePipelinePackageRequirements,
  probePipelinePackageRequirement,
} from '../pipelines/pipeline-package-service';
import { serializeSharedCollectionForHash } from '@canopy/protocol/collections';
import { installSubjectCapabilityPackage } from '../skills/skill-package-install';
import { runSkillMutation } from '../skills/skill-mutations';
import { assertStoredSkillContext } from '../skills/skill-install-context';
import { getSkillDir, getSourceDir } from '../skills/paths';
import { lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  getMcpServerStatusByCatalogId,
  getMcpServerStatusByName,
} from '../mcp/connection-status';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';
import type { McpServerStatusEntry } from '@canopy/execution-engine/types/mcp-servers';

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

export async function resolveCollectionMcpRequirements(
  requirements: readonly PipelinePackageEnvironmentRequirement[],
  probes: {
    byCatalogId: (value: string) => Promise<McpServerStatusEntry | null>;
    byName: (value: string) => Promise<McpServerStatusEntry | null>;
  } = {
    byCatalogId: getMcpServerStatusByCatalogId,
    byName: getMcpServerStatusByName,
  },
): Promise<{
  mcpServerRefs: Array<{ serverId: string; configId: string }>;
  unmetRequirements: PipelinePackageEnvironmentRequirement[];
}> {
  const mcpServerRefs = new Map<
    string,
    { serverId: string; configId: string }
  >();
  const unmetRequirements: PipelinePackageEnvironmentRequirement[] = [];
  for (const requirement of requirements) {
    if (requirement.kind !== 'mcp') continue;
    const status =
      (await probes.byCatalogId(requirement.displayName)) ??
      (await probes.byName(requirement.displayName));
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
    probeRequirement: typeof probePipelinePackageRequirement;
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

export async function listSharedCollectionsForCaller(
  request: ListSharedCollectionsRequest,
): Promise<Awaited<ReturnType<CollectionsAPI['listShared']>>> {
  await assertCollectionsSupported();
  return listSharedCollections(request);
}

export async function getSharedCollectionForCaller(
  collectionId: string,
): Promise<Awaited<ReturnType<CollectionsAPI['getShared']>>> {
  await assertCollectionsSupported();
  return getSharedCollection(collectionId);
}

export function createSharedCollectionForCaller(
  request: CreateSharedCollectionRequest,
): ReturnType<CollectionsAPI['createShared']> {
  return toShareOperationResult(async () => {
    await withShareStage('access', assertCollectionsSupported);
    const detail = await createSharedCollection(request);
    if (request.sourceCollectionId) {
      try {
        const persisted = await writeCollectionRemoteMetadata(
          request.sourceCollectionId,
          {
            accountId: detail.createdBy.id,
            remoteId: detail.id,
            contentHash: detail.contentHash,
            shareScope: detail.shareScope,
            sharedAt: detail.updatedAt,
          },
        );
        if (!persisted) {
          throw new Error('Failed to store Collection share link.');
        }
      } catch {
        await deleteSharedCollection({ collectionId: detail.id });
        // The share was removed again, so nothing stayed published.
        throw new ShareOperationError(
          'unknown',
          'Failed to store Collection share link.',
        );
      }
    }
    return detail;
  });
}

export function updateSharedCollectionForCaller(
  request: UpdateSharedCollectionRequest,
): ReturnType<CollectionsAPI['updateShared']> {
  return toShareOperationResult(async () => {
    await withShareStage('access', assertCollectionsSupported);
    const detail = await updateSharedCollection(request);
    const { sourceCollectionId } = request;
    if (sourceCollectionId) {
      // The update has landed; only storing its local link can fail here.
      await withShareStage('finish', async () => {
        const stored = await writeCollectionRemoteMetadata(sourceCollectionId, {
          accountId: detail.createdBy.id,
          remoteId: detail.id,
          contentHash: detail.contentHash,
          shareScope: detail.shareScope,
          sharedAt: detail.updatedAt,
        });
        if (!stored) {
          throw new Error('Failed to store Collection share link.');
        }
      });
    }
    return detail;
  });
}

export async function deleteSharedCollectionForCaller(
  request: DeleteSharedCollectionRequest,
): Promise<Awaited<ReturnType<CollectionsAPI['deleteShared']>>> {
  await assertCollectionsSupported();
  await deleteSharedCollection(request);
  await clearCollectionRemoteMetadataByRemoteId(request.collectionId);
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
            checkBeforeMaterialization: async (): Promise<void> => {
              guard.checkpoint();
              // Before any folder is made, within PR-C's check budget: a
              // cached package skips the hosted reads that see a share change.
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
    async (_event, request: DuplicateLocalCollectionRequest) => {
      const { duplicateLocalCollection } =
        await import('./collection-mutations');
      return duplicateLocalCollection(request);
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
    (_event, request: ListSharedCollectionsRequest) =>
      listSharedCollectionsForCaller(request),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_GET,
    (_event, collectionId: string) =>
      getSharedCollectionForCaller(collectionId),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_CREATE,
    (_event, request: CreateSharedCollectionRequest) =>
      createSharedCollectionForCaller(request),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_UPDATE,
    (_event, request: UpdateSharedCollectionRequest) =>
      updateSharedCollectionForCaller(request),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_DELETE,
    (_event, request: DeleteSharedCollectionRequest) =>
      deleteSharedCollectionForCaller(request),
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_PUBLIC_PUBLISH,
    async (_event, collectionId: string) => {
      await assertCollectionsSupported();
      return publishCollectionPublicShare(collectionId);
    },
  );

  registerIpcHandler(
    COLLECTIONS_CHANNELS.SHARED_PUBLIC_REVOKE,
    async (_event, collectionId: string) => {
      await assertCollectionsSupported();
      await revokeCollectionPublicShare(collectionId);
    },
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
    (_event, analysisId: string) => cancelPackageAnalysis(analysisId),
  );
  registerIpcHandler(
    COLLECTIONS_CHANNELS.PACKAGE_COMMIT,
    (event, request: CommitCollectionCapabilityPackageRequest) =>
      toShareOperationResult(async () => {
        await assertCollectionsSupported();
        return createSubjectCapabilityPackage(request, () =>
          BrowserWindow.fromWebContents(event.sender),
        );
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
