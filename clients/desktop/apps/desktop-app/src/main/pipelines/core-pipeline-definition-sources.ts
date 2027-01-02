import { AsyncLocalStorage } from 'node:async_hooks';
import {
  removeInstalledDefinition,
  restoreInstalledDefinition,
  writeInstalledDefinition,
} from './installed-definition-writes';
import { noteRoutedRemoteImportRead } from './installed-definition-writes';
import { workflowInstallEvent } from './workflow-install-provenance';
import { lstat, readFile, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import {
  assertOrganizationPipelineAllowed,
  organizationPipelinesSwitchedOff,
} from '../organization-capabilities/pipeline-gate';
import {
  createPipelineDefinitionService,
  pipelineDefinitionChecksum,
  PipelineDefinitionSourceError,
  type PipelineDefinitionService,
  type PipelineDefinitionSourceContext,
  type PipelineDefinitionSourceDocument,
  type PipelineDefinitionSourceEntry,
  type PipelineDefinitionCopy,
  type PipelineDefinitionInstall,
  type PipelineDefinitionRemote,
  type PipelineDefinitionRemoteReader,
  type PipelineDefinitionSourcePort,
} from '@canopy/core-runtime/node/pipeline';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  PIPELINE_DEFINITION_LIST_MAX_LIMIT,
  type CanopyWorkspaceScope,
  type PipelineDefinition,
  type PipelineDefinitionSummary,
} from '@canopy/protocol/canopy-core';
import {
  buildSharedPipelineId,
  isAddressableSharedPipelineRemoteId,
  parseSharedPipelineLocalId,
  type SharedPipelineDetail,
  type SharedPipelineSummary,
} from '@canopy/protocol/pipelines';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { validateId } from '../lib/validation';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import { hashPipelinePackageYaml } from '@canopy/desktop-shared/node';
import { localPipelineNormalizeOptions } from '@canopy/desktop-shared/node/pipelines/definition-sources';
import { backgroundExecutionDeniedMessage } from '@canopy/execution-engine/lib/automation-context-copy';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { retireDeletedUserWorkflowChatScopesInBackground } from '../pipeline-editor/workflow-chat-registry';
import { isPathInside } from '../lib/path-safety';
import { readPreferencesFile } from '../lib/preferences-store';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import { recordSharedItemLocalUninstall } from '../canopy-cloud/shared-item-subscriptions';
import {
  assertCanopyCloudCapability,
  CanopyCloudClientError,
} from '../canopy-cloud/client';
import {
  getSharedPipeline,
  getSharedPipelineForExecutionContext,
  listSharedPipelines,
} from './canopy-server-client';
import {
  assertStoredPipelineContext,
  copyPipelineInstallOrigin,
  filterProjectPipelineContexts,
  projectPipelinesVisible,
  recordSharedPipelineInstall,
  filterStoredPipelineContexts,
  readProjectPipelineOwner,
} from './pipeline-install-context';
import {
  beginPipelineInstallIntent,
  PipelineInstallCleanupPendingError,
  sealCommittedImportReceipt,
} from './pipeline-install-intents';
import {
  deleteUserPipelineLocalMetadata,
  isPipelineLocalMetadataReadable,
  readPipelineLocalMetadata,
  recordPrecommitUserPipelineOwnerDurable,
} from './pipeline-local-metadata-store';
import {
  dropPackageInstallInBackground,
  readPublicPipelineShareRemote,
} from './pipeline-package-service';
import type { PipelinePackageRetirementReplay } from './pipeline-package-install-store';
import {
  getUserPipelineOwner,
  isLocalUserPipeline,
  selectedOwnerContext,
  validatePipelineOwnerTargetsOnSave,
} from './pipeline-owner-policy';
import * as localPipelines from './pipeline-service';
import { deletePipelinePluginCollectionPreferences } from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import {
  discoverProjectPipelines,
  readProjectPipelinesWithinBounds,
  UNATTENDED_PROJECT_DISCOVERY_LIMITS,
} from './project-pipeline-discovery';
import {
  sharedProjectDiscovery,
  type ContainedProjectPipeline,
} from './shared-project-discovery';
import {
  presentedPipeline,
  presentPipeline,
  presentSourceFailure,
} from './pipeline-definition-presentation';
import {
  assertPipelineContext,
  isPipelineContextDenial,
  pipelineResourceContextEnabled,
} from './resource-lanes';
import { noteDefinitionRemoved } from './removed-definitions';
import {
  getDesktopPipelineDefinitionRoute,
  type DaemonPipelineDefinitionRoute,
} from '../canopy-runtime/daemon-pipeline-definition-route';

function isoTimestamp(value: string | undefined): string | null {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function infoEntry(
  info: PipelineInfo,
  source: PipelineDefinitionSourceEntry['source'],
): PipelineDefinitionSourceEntry {
  return {
    source,
    definitionId: info.id,
    name: info.name,
    description: info.description ?? '',
    icon: info.icon ?? '',
    readonly: info.readonly,
    revision: 0,
    owner: null,
    createdAt: isoTimestamp(info.createdAt),
    updatedAt: isoTimestamp(info.updatedAt),
    ...(info.triggerTypes ? { triggerTypes: info.triggerTypes } : {}),
    ...(info.scopes ? { executionScopes: info.scopes } : {}),
    ...(info.curatedContentHash
      ? { checksum: `sha256:${info.curatedContentHash}` }
      : {}),
  };
}

export function storedOwner(definitionId: string): string | null {
  if (!isPipelineLocalMetadataReadable()) {
    if (!pipelineResourceContextEnabled()) return null;
    throw new PipelineDefinitionSourceError(
      'core.pipeline.contextMismatch',
      backgroundExecutionDeniedMessage('unknown-provenance'),
    );
  }
  return (
    readPipelineLocalMetadata({
      type: 'stored',
      source: 'user',
      value: definitionId,
    }).owner ?? null
  );
}

async function assertOwnerContext(assert: () => Promise<void>): Promise<void> {
  try {
    await assert();
  } catch (error) {
    if (isPipelineContextDenial(error))
      throw new PipelineDefinitionSourceError(
        'core.pipeline.contextMismatch',
        error.message,
        error,
      );
    throw error;
  }
}

function storedPort(
  store: PipelineDefinitionSourcePort,
): PipelineDefinitionSourcePort {
  return {
    sources: store.sources,
    list: async (
      context,
    ): Promise<readonly PipelineDefinitionSourceEntry[]> => {
      const entries = await store.list(
        pipelineResourceContextEnabled() && !isPipelineLocalMetadataReadable()
          ? {
              ...context,
              sources: context.sources.filter((source) => source !== 'user'),
            }
          : context,
      );
      const visible = new Set(
        (
          await filterStoredPipelineContexts(
            entries.map((entry) => ({ id: entry.definitionId })),
            context.scope.workspaceId,
          )
        ).map((row) => row.id),
      );
      return entries.filter((entry) => visible.has(entry.definitionId));
    },
    read: async (
      source,
      definitionId,
      context,
    ): Promise<PipelineDefinitionSourceDocument | null> => {
      const document = await store.read(source, definitionId, context);
      if (!document) return null;
      if (context.owner !== undefined) {
        await assertOwnerContext(() =>
          assertStoredPipelineContext(
            definitionId,
            context.scope.workspaceId,
            context.owner,
          ),
        );
        return document;
      }
      const [visible] = await filterStoredPipelineContexts(
        [{ id: definitionId }],
        context.scope.workspaceId,
      );
      if (!visible)
        throw new PipelineDefinitionSourceError(
          'core.pipeline.contextMismatch',
          'Workflow unavailable (context-mismatch)',
        );
      return document;
    },
  };
}

async function projectCheckout(scope: CanopyWorkspaceScope): Promise<string> {
  if (!scope.workspaceId || !scope.worktreeId)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.scopeInvalid',
      'A project workflow needs a workspace and worktree scope.',
    );
  const member =
    scope.repoId !== undefined && scope.repoId !== WORKSPACE_ROOT_REPO_ID
      ? scope.repoId
      : undefined;
  const [
    { isCoworkWorkspace },
    { resolveRegisteredChatWorktree, resolveWorktreeCwd },
  ] = await Promise.all([
    import('../lib/workspace-registry'),
    import('../lib/resolve-worktree'),
  ]);
  let workspaceId: string;
  let worktreeId: string;
  try {
    ({ projectId: workspaceId, worktreeId } = resolveRegisteredChatWorktree(
      scope.workspaceId,
      scope.worktreeId,
    ));
  } catch (error) {
    throw new PipelineDefinitionSourceError(
      'core.pipeline.scopeInvalid',
      'The workflow scope names an unresolvable chat worktree.',
      error,
    );
  }
  if (isCoworkWorkspace(workspaceId) && member === undefined) {
    try {
      return resolveWorktreeCwd(workspaceId, worktreeId);
    } catch (error) {
      throw new PipelineDefinitionSourceError(
        'core.pipeline.scopeInvalid',
        'The workflow scope names an unknown Cowork project.',
        error,
      );
    }
  }
  const { getWorktreeDir, getWorkspaceWorktreeRootRepoDir } =
    await import('../lib/paths');
  const { readAllSidebarItems } = await import('../lib/sidebar-items');
  const item = (await readAllSidebarItems()).items.find(
    (candidate) => candidate.id === workspaceId,
  );
  const worktrees = item && 'worktrees' in item ? item.worktrees : [];
  if (!item || !worktrees.some((worktree) => worktree.uuid === worktreeId))
    throw new PipelineDefinitionSourceError(
      'core.pipeline.scopeInvalid',
      'The workflow scope names an unknown worktree.',
    );
  if (member === undefined)
    return item.type === 'single-repo'
      ? getWorktreeDir(workspaceId, worktreeId)
      : getWorkspaceWorktreeRootRepoDir(workspaceId, worktreeId);
  if (item.type === 'single-repo')
    throw new PipelineDefinitionSourceError(
      'core.pipeline.scopeInvalid',
      'A single-repository project has no member repositories.',
    );
  try {
    return resolveWorktreeCwd(workspaceId, worktreeId, member);
  } catch (error) {
    throw new PipelineDefinitionSourceError(
      'core.pipeline.scopeInvalid',
      'The workflow scope names an unknown repository.',
      error,
    );
  }
}

function visibleProjectPipelines(
  context: PipelineDefinitionSourceContext,
): Promise<ContainedProjectPipeline[]> {
  return sharedProjectDiscovery(
    JSON.stringify([
      context.scope.workspaceId,
      context.scope.worktreeId,
      context.scope.repoId,
      context.projectDiscovery ?? 'full',
    ]),
    () => discoverVisibleProjectPipelines(context),
  );
}

async function discoverWithinBounds(cwd: string): Promise<PipelineInfo[]> {
  const { pipelines, truncated } = await readProjectPipelinesWithinBounds(
    cwd,
    UNATTENDED_PROJECT_DISCOVERY_LIMITS,
  );
  if (truncated)
    throw new Error(
      'The project workflows exceed the bounds of an unattended read.',
    );
  return pipelines;
}

async function discoverVisibleProjectPipelines(
  context: PipelineDefinitionSourceContext,
): Promise<ContainedProjectPipeline[]> {
  if (context.projectDiscovery === 'bounded')
    return discoverBoundedProjectPipelines(context);
  const cwd = await projectCheckout(context.scope);
  const checkout = await realpath(cwd);
  const discovered = await discoverProjectPipelines(cwd);
  const canonical = await canonicalPathsInCheckout(discovered, checkout);
  const visible = new Set(
    await filterProjectPipelineContexts(
      discovered.filter((_info, index) => canonical[index] !== undefined),
      cwd,
      context.scope.workspaceId,
      context.owner,
    ),
  );
  return discovered.flatMap((info, index) => {
    const canonicalPath = canonical[index];
    return canonicalPath !== undefined && visible.has(info)
      ? [{ info, canonicalPath }]
      : [];
  });
}

function canonicalPathsInCheckout(
  discovered: readonly PipelineInfo[],
  checkout: string,
): Promise<(string | undefined)[]> {
  return Promise.all(
    discovered.map(async (info) => {
      if (!info.filePath) return undefined;
      const file = await realpath(info.filePath).catch(() => undefined);
      return file !== undefined && isPathInside(checkout, file)
        ? file
        : undefined;
    }),
  );
}

async function discoverBoundedProjectPipelines(
  context: PipelineDefinitionSourceContext,
): Promise<ContainedProjectPipeline[]> {
  const { workspaceId, worktreeId, repoId } = context.scope;
  if (
    !workspaceId ||
    !worktreeId ||
    (repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID)
  )
    throw new PipelineDefinitionSourceError(
      'core.pipeline.scopeInvalid',
      'A bounded project listing needs a workspace and worktree scope and reads the worktree root only.',
    );
  if (!(await projectPipelinesVisible(workspaceId, context.owner))) return [];
  context.signal.throwIfAborted();
  let discovered: PipelineInfo[];
  let checkout: string;
  try {
    const cwd = await boundedProjectCheckout(workspaceId, worktreeId);
    checkout = await realpath(cwd);
    discovered = await discoverWithinBounds(cwd);
  } catch (error) {
    if (!(await projectPipelinesVisible(workspaceId, context.owner))) return [];
    throw error;
  }
  const canonical = await canonicalPathsInCheckout(discovered, checkout);
  context.signal.throwIfAborted();
  if (!(await projectPipelinesVisible(workspaceId, context.owner))) return [];
  return discovered.flatMap((info, index) => {
    const canonicalPath = canonical[index];
    return canonicalPath !== undefined ? [{ info, canonicalPath }] : [];
  });
}

async function boundedProjectCheckout(
  workspaceId: string,
  worktreeId: string,
): Promise<string> {
  const { getWorkspaceType } = await import('../lib/workspace-registry');
  const { getWorktreeDir, getWorkspaceWorktreeRootRepoDir } =
    await import('../lib/paths');
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  const type = getWorkspaceType(workspaceId);
  if (type !== 'single-repo' && type !== 'multi-repo')
    throw new PipelineDefinitionSourceError(
      'core.pipeline.scopeInvalid',
      'A bounded project listing reads a code project worktree only.',
    );
  const worktreeDir = getWorktreeDir(workspaceId, worktreeId);
  const checkout =
    type === 'single-repo'
      ? worktreeDir
      : getWorkspaceWorktreeRootRepoDir(workspaceId, worktreeId);
  const [linkStats, worktreesRoot, realCheckout] = await Promise.all([
    lstat(worktreeDir),
    realpath(path.dirname(worktreeDir)),
    realpath(checkout),
  ]);
  if (linkStats.isSymbolicLink() || !isPathInside(worktreesRoot, realCheckout))
    throw new PipelineDefinitionSourceError(
      'core.pipeline.scopeInvalid',
      "The worktree's checkout is not inside its project.",
    );
  return checkout;
}

export function projectPort(): PipelineDefinitionSourcePort {
  return {
    sources: ['project'],
    optional: true,
    list: async (context) =>
      (await visibleProjectPipelines(context)).map(({ info }) => {
        presentPipeline('listed', 'project', info.id, { kind: 'info', info });
        return infoEntry(info, 'project');
      }),
    read: async (
      _source,
      definitionId,
      context,
    ): Promise<PipelineDefinitionSourceDocument | null> => {
      const found = (await visibleProjectPipelines(context)).find(
        (candidate) => candidate.info.id === definitionId,
      );
      if (!found) return null;
      presentPipeline('read', 'project', definitionId, {
        kind: 'info',
        info: found.info,
      });
      return {
        ...infoEntry(found.info, 'project'),
        format: 'yaml',
        text: await readFile(found.canonicalPath, 'utf8'),
      };
    },
  };
}

export function curatedPort(): PipelineDefinitionSourcePort {
  return {
    sources: ['curated'],
    optional: true,
    list: async (): Promise<readonly PipelineDefinitionSourceEntry[]> => {
      const { listManagedCuratedPipelines } =
        await import('./curated-pipeline-catalog');
      const rows = await listManagedCuratedPipelines().catch(
        (error: unknown) => {
          presentSourceFailure('curated', error);
          throw error;
        },
      );
      return rows.map((info) => {
        presentPipeline('listed', 'curated', info.id, { kind: 'info', info });
        return infoEntry({ ...info, readonly: true }, 'curated');
      });
    },
    read: async (
      _source,
      definitionId,
    ): Promise<PipelineDefinitionSourceDocument | null> => {
      const { CuratedPipelineMissingError, readManagedCuratedPipeline } =
        await import('./curated-pipeline-catalog');
      const { data, rawPipeline } = await readManagedCuratedPipeline(
        definitionId,
      ).catch((error: unknown) => {
        throw error instanceof CuratedPipelineMissingError ||
          isCloudNotFound(error)
          ? new PipelineDefinitionSourceError(
              'core.pipeline.definitionNotFound',
              error.message,
              error,
            )
          : error;
      });
      presentPipeline('read', 'curated', definitionId, {
        kind: 'data',
        data,
        ...(data.pipelinePackage
          ? { pipelinePackage: data.pipelinePackage }
          : {}),
      });
      return {
        ...infoEntry({ ...data.info, readonly: true }, 'curated'),
        format: 'yaml',
        text: rawPipeline,
      };
    },
    remote: async (
      _source,
      definitionId,
    ): Promise<PipelineDefinitionRemote> => {
      const { readCuratedPipelineRemote } =
        await import('./curated-pipeline-catalog');
      try {
        return remoteKeepingMessages(
          await readCuratedPipelineRemote(definitionId),
        );
      } catch (error) {
        throw remoteSourceError(error);
      }
    },
  };
}

function remoteSourceError(error: unknown): PipelineDefinitionSourceError {
  if (error instanceof PipelineDefinitionSourceError) return error;
  return new PipelineDefinitionSourceError(
    isCloudNotFound(error)
      ? 'core.pipeline.remoteNotFound'
      : isPipelineContextDenial(error)
        ? 'core.pipeline.contextMismatch'
        : 'core.pipeline.sourceUnavailable',
    errorMessage(error),
    error,
  );
}

function remoteKeepingMessages(
  remote: PipelineDefinitionRemote,
): PipelineDefinitionRemote {
  noteRoutedRemoteImportRead({ remoteVersion: remote.remoteVersion });
  return {
    document: remote.document,
    remoteVersion: remote.remoteVersion,
    ...(remote.installTarget
      ? {
          installTarget: () =>
            (remote.installTarget?.() ?? Promise.resolve(null)).then(
              (installTarget) => {
                noteRoutedRemoteImportRead({ installTarget });
                return installTarget;
              },
              (error: unknown) => {
                throw remoteSourceError(error);
              },
            ),
        }
      : {}),
    ...(remote.packageManifest
      ? {
          packageManifest: () =>
            (remote.packageManifest?.() ?? Promise.resolve(undefined)).then(
              (packageManifest) => {
                if (packageManifest)
                  noteRoutedRemoteImportRead({ packageManifest });
                return packageManifest;
              },
              (error: unknown) => {
                throw remoteSourceError(error);
              },
            ),
        }
      : {}),
    install: (write, context) =>
      remote.install(write, context).catch((error: unknown) => {
        throw remoteSourceError(error);
      }),
  };
}

function publicShareRemoteReader(): PipelineDefinitionRemoteReader {
  return {
    source: 'publicShare',
    remote: async (
      definitionId,
      context,
    ): Promise<PipelineDefinitionRemote | null> => {
      let remote: Awaited<ReturnType<typeof readPublicPipelineShareRemote>>;
      try {
        remote = await readPublicPipelineShareRemote(
          definitionId,
          context.expectedRemoteVersion,
        );
      } catch (error) {
        throw remoteSourceError(error);
      }
      if (!remote) return null;
      const share = remote;
      return remoteKeepingMessages({
        document: {
          name: share.name,
          description: share.description,
          icon: share.icon,
          format: 'yaml',
          text: share.rawPipeline,
        },
        remoteVersion: share.remoteVersion,
        installTarget: () => share.installTarget(),
        packageManifest: () => share.packageManifest(),
        install: async (write): Promise<PipelineDefinitionSourceDocument> => {
          const info = await share.install(write);
          return {
            ...infoEntry(info, 'user'),
            revision: info.revision ?? 0,
            format: 'yaml',
            text: write.text,
          };
        },
      });
    },
  };
}

function packagedPipelineRemoteReader(): PipelineDefinitionRemoteReader {
  return {
    source: 'package',
    remote: async (definitionId): Promise<PipelineDefinitionRemote | null> => {
      const { readPackagedPipelineRemote } =
        await import('./automation-pipeline-install');
      let remote: Awaited<ReturnType<typeof readPackagedPipelineRemote>>;
      try {
        remote = await readPackagedPipelineRemote(definitionId);
      } catch (error) {
        throw remoteSourceError(error);
      }
      if (!remote) return null;
      const packaged = remote;
      return remoteKeepingMessages({
        document: {
          name: packaged.name,
          description: packaged.description,
          icon: packaged.icon,
          format: 'yaml',
          text: packaged.rawPipeline,
        },
        remoteVersion: packaged.remoteVersion,
        install: async (write): Promise<PipelineDefinitionSourceDocument> => {
          const info = await packaged.install(write);
          return {
            ...infoEntry(info, 'user'),
            revision: info.revision ?? 0,
            format: 'yaml',
            text: write.text,
          };
        },
      });
    },
  };
}

export async function installSharedPipeline(
  detail: SharedPipelineDetail,
  write: PipelineDefinitionInstall,
): Promise<PipelineInfo> {
  const id = write.definitionId;
  const importBoundary = pipelineImportBoundaryContext.getStore();
  const ownerContext =
    write.replaces && isLocalUserPipeline(id)
      ? await getUserPipelineOwner(id)
      : (importBoundary?.owner ?? (await selectedOwnerContext()));
  const ownerRefusal = await validatePipelineOwnerTargetsOnSave(
    write.pipeline,
    ownerContext,
  );
  if (ownerRefusal !== null)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.contextMismatch',
      ownerRefusal,
    );
  const previous = write.replaces ? localPipelines.getPipeline(id) : undefined;
  const previousRaw = write.replaces
    ? localPipelines.getPipelineText(id)
    : undefined;
  const intent = await beginPipelineInstallIntent('shared');
  let savedDefinition = false;
  let savedId = id;
  let writtenRevision: number | undefined;
  let undoReceipt: (() => Promise<void>) | undefined;
  let undoPrecommitOwner: (() => void) | undefined;
  try {
    if (
      write.replaces &&
      (!previous?.success ||
        !previous.data ||
        !previousRaw?.success ||
        !previousRaw.data)
    )
      throw new Error('Workflow unavailable (unknown-provenance)');
    await intent.noteDefinition({
      definitionId: id,
      change: write.replaces ? 'replaced' : 'created',
      contentHash: hashPipelinePackageYaml(write.text),
    });
    if (!write.replaces) {
      const precommitOwner = recordPrecommitUserPipelineOwnerDurable(
        id,
        ownerContext,
      );
      if (!precommitOwner.ok) throw new Error(precommitOwner.message);
      undoPrecommitOwner = precommitOwner.restore;
    }
    savedDefinition = write.replaces;
    const result = await writeInstalledDefinition(
      {
        expectedRevision: previous?.data?.info.revision,
        id,
        name: write.name,
        description: write.description,
        icon: write.icon,
        content: write.pipeline,
        rawContent: write.text,
      },
      write.replaces ? undefined : { id },
    );
    if (!result.success || !result.data)
      throw new Error(result.error ?? 'Failed to save the workflow');
    savedDefinition = true;
    savedId = result.data.id;
    writtenRevision = result.data.revision;
    if (result.data.id !== id)
      throw new Error('Pipeline create identity mismatch');
    await recordSharedPipelineInstall(
      detail,
      id,
      (undo) => {
        undoReceipt = undo;
      },
      (effect) => intent.noteReceipt(id, effect),
    );
    if (write.replaces) await intent.removeInstallRecord(id);
    const receiptBoundary = importBoundary?.receipt;
    const commitReceiptCiphertext = receiptBoundary
      ? await sealCommittedImportReceipt(intent.id, {
          version: 1,
          ...(receiptBoundary.draftKey === undefined
            ? {}
            : { draftKey: receiptBoundary.draftKey }),
          callerKey: receiptBoundary.callerKey,
          createIdempotencyKey: receiptBoundary.createIdempotencyKey,
          requestFingerprint: receiptBoundary.requestFingerprint,
          definitionId: result.data.id,
          revision: result.data.revision,
          checksum: pipelineDefinitionChecksum(write.text),
          enabled: !(await readPreferencesFile()).disabledPipelineIds.includes(
            result.data.id,
          ),
          owner: ownerContext,
          remoteDefinitionId: buildSharedPipelineId(
            CANOPY_CLOUD_SERVER_ID,
            detail.id,
          ),
          remoteVersion: detail.contentHash ?? null,
        })
      : undefined;
    await intent.finish(
      [
        {
          definitionId: result.data.id,
          revision: result.data.revision,
          event: workflowInstallEvent(!write.replaces, result.data.updatedAt),
        },
      ],
      {
        remoteId: detail.id,
        sourceKind: 'shared',
        contentHash: detail.contentHash,
        localId: id,
      },
      commitReceiptCiphertext,
      commitReceiptCiphertext !== undefined
        ? { deferCommitReceiptFinalization: true }
        : undefined,
    );
    if (importBoundary && commitReceiptCiphertext !== undefined) {
      importBoundary.committedIntentId = intent.id;
    }
    notifyDesktopInventoryChanged(['pipelines']);
    return result.data;
  } catch (error) {
    if (error instanceof PipelineInstallCleanupPendingError)
      throw new PipelineDefinitionSourceError(
        'core.pipeline.sourceUnavailable',
        error.message,
        error,
      );
    const failures = [errorMessage(error)];
    try {
      if (savedDefinition && writtenRevision !== undefined) {
        if (previous?.data && previousRaw?.data) {
          const restored = await restoreInstalledDefinition(
            id,
            {
              name: previous.data.info.name,
              description: previous.data.info.description,
              icon: previous.data.info.icon,
              rawContent: previousRaw.data,
            },
            writtenRevision,
          );
          if (!restored.ok) throw new Error(restored.message);
        } else {
          const removed = await removeInstalledDefinition(
            savedId,
            writtenRevision,
          );
          if (!removed.ok) throw new Error(removed.message);
          undoPrecommitOwner?.();
          undoPrecommitOwner = undefined;
        }
      } else if (undoPrecommitOwner) {
        undoPrecommitOwner();
        undoPrecommitOwner = undefined;
      }
      await undoReceipt?.();
    } catch (rollbackError) {
      failures.push(errorMessage(rollbackError));
    }
    try {
      await intent.rollBack();
    } catch (rollbackError) {
      if (failures.length > 1)
        logMainProcessWarn(
          '[pipelines] Install intent rollback failed',
          rollbackError,
        );
      else failures.push(errorMessage(rollbackError));
    }
    throw new PipelineDefinitionSourceError(
      isPipelineContextDenial(error)
        ? 'core.pipeline.contextMismatch'
        : 'core.pipeline.sourceUnavailable',
      failures.join('; '),
      error,
    );
  }
}

export function sharedInstallDisplay(detail: SharedPipelineDetail): {
  name: string;
  description: string;
  icon: string;
} {
  try {
    const content = parsePipelineText(detail.rawPipeline);
    return {
      name: content.name,
      description: content.description ?? detail.description,
      icon: content.icon ?? '',
    };
  } catch {
    return { name: detail.name, description: detail.description, icon: '' };
  }
}

function isCloudNotFound(error: unknown): error is CanopyCloudClientError {
  return error instanceof CanopyCloudClientError && error.status === 404;
}

export function sharedPipelineReadError(error: unknown): unknown {
  if (isCloudNotFound(error))
    return new PipelineDefinitionSourceError(
      'core.pipeline.definitionNotFound',
      error.message,
      error,
    );
  if (isPipelineContextDenial(error))
    return new PipelineDefinitionSourceError(
      'core.pipeline.contextMismatch',
      error.message,
      error,
    );
  return error;
}

export function sharedPipelineRows<Row extends { id: string }>(
  rows: readonly Row[],
): Row[] {
  return rows.filter((row) => isAddressableSharedPipelineRemoteId(row.id));
}

function presentSharedPipeline(
  view: 'listed' | 'read',
  pipeline: SharedPipelineSummary,
): string {
  const definitionId = buildSharedPipelineId(
    CANOPY_CLOUD_SERVER_ID,
    pipeline.id,
  );
  presentPipeline(view, 'shared', definitionId, { kind: 'shared', pipeline });
  return definitionId;
}

export function sharedPort(): PipelineDefinitionSourcePort {
  return {
    sources: ['shared'],
    optional: true,
    list: async (
      context,
    ): Promise<readonly PipelineDefinitionSourceEntry[]> => {
      let listed: Awaited<ReturnType<typeof listSharedPipelines>>;
      let switchedOff: ReadonlySet<string>;
      try {
        await assertCanopyCloudCapability('pipelines-crud-v1');
        [listed, switchedOff] = await Promise.all([
          listSharedPipelines({
            limit: 100,
            ...(context.query === undefined ? {} : { q: context.query }),
          }),
          organizationPipelinesSwitchedOff(context.scope.workspaceId),
        ]);
      } catch (error) {
        presentSourceFailure('shared', error);
        throw error;
      }
      return sharedPipelineRows(listed.data)
        .filter((pipeline) => !switchedOff.has(pipeline.id))
        .map((pipeline) => ({
          source: 'shared',
          definitionId: presentSharedPipeline('listed', pipeline),
          name: pipeline.name,
          description: pipeline.description,
          icon: pipeline.icon,
          readonly: !pipeline.canUpdate,
          revision: 0,
          owner: null,
          createdAt: isoTimestamp(pipeline.createdAt),
          updatedAt: isoTimestamp(pipeline.updatedAt),
          triggerTypes: pipeline.triggerTypes,
          ...(pipeline.scopes ? { executionScopes: pipeline.scopes } : {}),
        }));
    },
    read: async (
      _source,
      definitionId,
      context,
    ): Promise<PipelineDefinitionSourceDocument | null> => {
      const parsed = parseSharedPipelineLocalId(definitionId);
      if (
        !parsed ||
        parsed.serverId !== CANOPY_CLOUD_SERVER_ID ||
        !isAddressableSharedPipelineRemoteId(parsed.remoteId)
      )
        return null;
      await assertCanopyCloudCapability('pipelines-crud-v1');
      let detail: Awaited<ReturnType<typeof getSharedPipeline>>;
      try {
        await assertOrganizationPipelineAllowed(
          context.scope.workspaceId,
          parsed.remoteId,
        );
        detail = await (context.owner === undefined
          ? getSharedPipeline(parsed.remoteId)
          : getSharedPipelineForExecutionContext(parsed.remoteId));
        await assertPipelineContext(
          { owner: detail.owner },
          context.scope.workspaceId,
          context.owner,
        );
      } catch (error) {
        throw sharedPipelineReadError(error);
      }
      presentSharedPipeline('read', detail);
      return {
        source: 'shared',
        definitionId,
        name: detail.name,
        description: detail.description,
        icon: detail.icon,
        readonly: !detail.canUpdate,
        revision: 0,
        owner: null,
        createdAt: isoTimestamp(detail.createdAt),
        updatedAt: isoTimestamp(detail.updatedAt),
        format: 'yaml',
        text: detail.rawPipeline,
      };
    },
    remote: async (
      _source,
      definitionId,
    ): Promise<PipelineDefinitionRemote | null> => {
      const parsed = parseSharedPipelineLocalId(definitionId);
      if (
        !parsed ||
        parsed.serverId !== CANOPY_CLOUD_SERVER_ID ||
        !isAddressableSharedPipelineRemoteId(parsed.remoteId)
      )
        return null;
      let detail: SharedPipelineDetail;
      try {
        detail = await getSharedPipeline(parsed.remoteId);
      } catch (error) {
        throw remoteSourceError(error);
      }
      noteRoutedRemoteImportRead({ remoteVersion: detail.contentHash });
      return {
        document: {
          source: 'shared',
          definitionId,
          ...sharedInstallDisplay(detail),
          readonly: !detail.canUpdate,
          revision: 0,
          owner: null,
          createdAt: isoTimestamp(detail.createdAt),
          updatedAt: isoTimestamp(detail.updatedAt),
          format: 'yaml',
          text: detail.rawPipeline,
        },
        remoteVersion: detail.contentHash,
        install: async (write): Promise<PipelineDefinitionSourceDocument> => {
          const info = await installSharedPipeline(detail, write);
          return {
            ...infoEntry(info, 'user'),
            revision: info.revision ?? 0,
            format: 'yaml',
            text: write.text,
          };
        },
      };
    },
  };
}

export async function assertWritableContext(
  definitionId: string,
): Promise<void> {
  try {
    await assertStoredPipelineContext(definitionId);
  } catch (error) {
    if (isPipelineContextDenial(error))
      throw new PipelineDefinitionSourceError(
        'core.pipeline.contextMismatch',
        error.message,
        error,
      );
    throw error;
  }
}

export async function applyUserPipelineSaveEffects(
  editedId: string,
  replay?: PipelinePackageRetirementReplay,
): Promise<void> {
  try {
    await dropPackageInstallInBackground(editedId, replay);
  } finally {
    notifyDesktopInventoryChanged(['pipelines']);
  }
}

export async function applyUserPipelineDeleteEffects(
  definitionId: string,
  replay?: PipelinePackageRetirementReplay,
): Promise<void> {
  noteDefinitionRemoved(definitionId, 'deleted');
  deleteUserPipelineLocalMetadata(definitionId);
  recordSharedItemLocalUninstall({ kind: 'pipeline', localId: definitionId });
  const detachFailure = await dropPackageInstallInBackground(
    definitionId,
    replay,
  ).then(
    () => undefined,
    (error: unknown) =>
      error instanceof Error ? error : new Error(String(error)),
  );
  retireDeletedUserWorkflowChatScopesInBackground(definitionId);
  notifyDesktopInventoryChanged(['pipelines']);
  await deletePipelinePluginCollectionPreferences(
    {
      type: 'stored',
      source: 'user',
      value: definitionId,
    },
    'electron_main',
  );
  if (detachFailure) throw detachFailure;
}

export async function assertPersonalProjectCopy(
  workspaceId: string | undefined,
): Promise<void> {
  let owner: Awaited<ReturnType<typeof readProjectPipelineOwner>>;
  try {
    owner = await readProjectPipelineOwner(workspaceId);
  } catch (error) {
    throw new PipelineDefinitionSourceError(
      'core.pipeline.contextMismatch',
      errorMessage(error),
      error,
    );
  }
  if (owner.type === 'organization')
    throw new PipelineDefinitionSourceError(
      'core.pipeline.contextMismatch',
      'Workflow unavailable (context-mismatch)',
    );
}

export async function recordPipelineCopyOrigin(
  origin: PipelineDefinitionCopy['origin'],
  definitionId: string,
): Promise<void> {
  const share = presentedPipeline('read', 'shared', origin.definitionId);
  if (
    origin.source === 'shared' &&
    share?.kind === 'shared' &&
    'rawPipeline' in share.pipeline
  )
    await recordSharedPipelineInstall(share.pipeline, definitionId);
  else if (origin.source !== 'project')
    await copyPipelineInstallOrigin(origin.definitionId, definitionId);
}

export async function readPipelineCopySource(
  origin: PipelineDefinitionCopy['origin'],
  scope: CanopyWorkspaceScope,
  signal: AbortSignal,
): Promise<
  | Pick<
      PipelineDefinitionSourceDocument,
      'name' | 'description' | 'icon' | 'format' | 'text'
    >
  | undefined
> {
  if (origin.source === 'user' || origin.source === 'bundled') return undefined;
  const port = [projectPort(), curatedPort(), sharedPort()].find((candidate) =>
    candidate.sources.includes(origin.source),
  );
  if (!port)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.sourceUnavailable',
      `This app cannot read ${origin.source} workflows.`,
    );
  const document = await port.read(origin.source, origin.definitionId, {
    scope,
    signal,
    sources: [origin.source],
  });
  if (!document)
    throw new PipelineDefinitionSourceError(
      'core.pipeline.definitionNotFound',
      `Workflow not found: ${origin.definitionId}`,
    );
  const { name, description, icon, format, text } = document;
  return { name, description, icon, format, text };
}

export interface PipelineImportBoundaryContext {
  readonly owner?: string;
  readonly receipt?: {
    readonly callerKey: string;
    readonly createIdempotencyKey: string;
    readonly requestFingerprint: string;
    readonly draftKey?: string;
  };
  committedIntentId?: string;
}

const pipelineImportBoundaryContext =
  new AsyncLocalStorage<PipelineImportBoundaryContext>();

export function withPipelineImportBoundaryContext<T>(
  context: PipelineImportBoundaryContext,
  run: () => Promise<T>,
): Promise<T> {
  return pipelineImportBoundaryContext.run(context, run);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function daemonEntry(
  summary: PipelineDefinitionSummary,
): PipelineDefinitionSourceEntry {
  return {
    source: summary.source,
    definitionId: summary.definitionId,
    name: summary.name,
    description: summary.description,
    icon: summary.icon,
    readonly: summary.readonly,
    revision: summary.revision,
    owner: summary.source === 'user' ? storedOwner(summary.definitionId) : null,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    triggerTypes: summary.triggerTypes,
    executionScopes: summary.executionScopes,
    ...(summary.checksum ? { checksum: summary.checksum } : {}),
  };
}

function daemonStoredPort(
  route: Pick<DaemonPipelineDefinitionRoute, 'list' | 'get'>,
): PipelineDefinitionSourcePort {
  const sources = ['bundled', 'user'] as const;
  return {
    sources,
    list: async (
      context,
    ): Promise<readonly PipelineDefinitionSourceEntry[]> => {
      const entries: PipelineDefinitionSourceEntry[] = [];
      let cursor: string | undefined;
      do {
        const page = await route.list(
          {
            scope: {},
            sources: context.sources.filter((source) =>
              (sources as readonly string[]).includes(source),
            ),
            limit: PIPELINE_DEFINITION_LIST_MAX_LIMIT,
            ...(cursor === undefined ? {} : { cursor }),
          },
          { signal: context.signal },
        );
        entries.push(...page.items.map(daemonEntry));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      return entries;
    },
    read: async (
      source,
      definitionId,
      context,
    ): Promise<PipelineDefinitionSourceDocument | null> => {
      let definition: PipelineDefinition;
      try {
        ({ definition } = await route.get(
          { definitionId, scope: {} },
          { signal: context.signal },
        ));
      } catch (error) {
        if (isCanopyNotFound(error)) return null;
        throw error;
      }
      if (definition.source !== source) return null;
      return {
        ...daemonEntry(definition),
        format: definition.format,
        text: definition.document,
      };
    },
  };
}

function isCanopyNotFound(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const payload: unknown = Reflect.get(error, 'payload');
  if (payload === null || typeof payload !== 'object') return false;
  const code: unknown = Reflect.get(payload, 'code');
  return code === 'core.pipeline.definitionNotFound';
}

export function createDesktopPipelineDefinitionService(): PipelineDefinitionService {
  return createPipelineDefinitionService({
    ports: [
      storedPort(daemonStoredPort(getDesktopPipelineDefinitionRoute())),
      projectPort(),
      curatedPort(),
      sharedPort(),
    ],
    remotes: [publicShareRemoteReader(), packagedPipelineRemoteReader()],
    disabledDefinitionIds: async () =>
      new Set((await readPreferencesFile()).disabledPipelineIds),
    normalizeOptions: localPipelineNormalizeOptions,
    servingTargetIds: [CANOPY_IN_PROCESS_WORKER_TARGET_ID],
  });
}
