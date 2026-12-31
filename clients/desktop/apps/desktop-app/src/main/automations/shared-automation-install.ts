import { randomUUID } from 'node:crypto';
import type {
  AutomationMutationResponse,
  InstallSharedAutomationRequest,
  InstallSharedAutomationResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE,
  automationConfigurationRevision,
  buildApplyUpdateRequest,
  buildInstallAutomationRequest,
  sharedUpdateRollbackAction,
  type InstallSharedAutomationBindings,
} from '@canopy/desktop-shared/lib/automation-install';
import { serializePipelineDocument } from '@canopy/desktop-shared/lib/automation-share/pipeline-document';
import { validateAutomationInstalledFrom } from '@canopy/desktop-shared/lib/automations';
import { hashPipelinePackageYaml } from '@canopy/desktop-shared/node';
import { backgroundExecutionDeniedMessage } from '@canopy/execution-engine/lib/automation-context-copy';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import {
  getStoredPipelineIndexEntry,
  readStoredPipelinePresence,
} from '@canopy/execution-engine/pipelines/store-read';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import {
  automationForReader,
  SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
  validatePipelinePluginPins,
  validateSharedAutomationDocument,
  type SharedAutomationDocument,
} from '@canopy/protocol/automations';
import {
  equivalentShareablePluginRefKeys,
  getShareablePluginRefKey,
  normalizeShareablePluginRef,
  type PinnedShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type {
  WorkflowProvenanceAuthor,
  WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { assertCanopyCloudCapability } from '../canopy-cloud/client';
import { deleteUserPipeline } from '../canopy-runtime/pipeline-definition-dispatch';
import { markDefinitionOwnerInFlight } from '../pipelines/daemon-definition-pending-owners';
import {
  discardStagedAutomationWorkflow,
  saveEditorPipeline,
} from '../pipelines/pipeline-handlers';
import {
  markUserPipelineInstalledCopy,
  readUserPipelineMetadata,
} from '../pipelines/pipeline-local-metadata-store';
import {
  installAutomationCapabilityPackage,
  removeAutomationCapabilityPackageInstall,
  type AutomationPackageInstallWrite,
} from '../pipelines/pipeline-package-service';
import { restorePackageInstallInDaemon } from '../lib/daemon-pipeline-package-route';
import { KeyedAsyncLock } from '../lib/keyed-async-lock';
import { getDataDir } from '../lib/paths';
import { findCapabilityPackageInstallByOwner } from '../pipelines/pipeline-package-install-store';
import {
  clearScheduleDisabledByFailedRollback,
  earlierRollbackHold,
  holdScheduleFailClosed,
  keepScheduleUndoHold,
  noteScheduleDisabledByFailedRollback,
  removeScheduleUndoHold,
  saveScheduleUndoHolds,
  type EarlierRollbackHold,
} from './schedule-fail-closed-hold';
import { onlyRunSettled } from '@canopy/core-runtime/node/automation/rollback-holds';
import {
  pipelineSchedules,
  scheduledUserPipelineId,
} from './workflow-schedules';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
import type { RequiredPluginMissingHere } from '../plugins/shareable-plugin-resolution';
import {
  createAutomationFromForm,
  updateAutomationFromForm,
  type FormSaveCaller,
} from './chat-automation-save';
import { projectOwnedChatAutomations } from './owned-chat-projection';
import {
  installCreatedScheduleIds,
  installWrittenSchedules,
  isInstallScheduleCurrent,
  newScheduleInstall,
  outsideScheduleInstall,
  runInScheduleInstall,
  SCHEDULE_CHANGED_DURING_INSTALL,
  trackInstallSchedule,
  type ScheduleInstallTransaction,
} from './schedule-provenance';
import {
  getAutomationsService,
  UnconfirmedAutomationCommit,
  type AutomationsService,
} from './service';

const AUTOMATION_CATALOG_CAPABILITY = 'automation-catalog-v1';

export type SharedAutomationInstaller = FormSaveCaller & {
  readonly composerOwner?: number;
  readonly expectedUpdatedAt?: string;
  readonly provenance: WorkflowProvenanceAuthor;
};

export class SharedAutomationInstallError extends Error {
  constructor(
    message: string,
    readonly enableRefused = false,
  ) {
    super(message);
  }
}

type SavedBundledPipeline =
  | {
      kind: 'created';
      id: string;
      revision: number | undefined;
    }
  | {
      kind: 'staged';
      id: string;
      revision: number | undefined;
      predecessor: { id: string; revision: number | undefined };
    }
  | {
      kind: 'overwritten';
      id: string;
      revision: number | undefined;
      previous: PipelineData;
      previousLog: WorkflowProvenanceLog | undefined;
    };

interface InstallProgress {
  readonly earlierHold: EarlierRollbackHold | undefined;
  pipeline?: SavedBundledPipeline;
  packageInstall?: {
    readonly schedule: ScheduledActivity;
    readonly write: AutomationPackageInstallWrite;
  };
}

async function installedCopy(
  service: AutomationsService,
  id: string,
): Promise<ScheduledActivity | undefined> {
  const listed = projectOwnedChatAutomations(
    await service.list(),
    await service.allActivities(),
  ).activities.find((activity) => activity.id === id);
  const chatAction = listed?.ownedPipeline?.chatAction;
  return listed && chatAction !== undefined
    ? { ...listed, action: chatAction }
    : listed;
}

export const SHARED_UPDATE_COPY_CHANGED =
  'This automation changed. Reopen it before applying the update.';

export async function sharedUpdateCopyChanged(
  id: string,
  reviewedConfiguration: string,
  service: AutomationsService = getAutomationsService(),
): Promise<boolean> {
  const copy = await installedCopy(service, id);
  return (
    copy === undefined ||
    automationConfigurationRevision(copy) !== reviewedConfiguration
  );
}

function currentRevision(id: string): number | undefined {
  const loaded = getStoredPipelineBySource('user', id);
  return loaded.success ? loaded.data?.info.revision : undefined;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function recordedPipeline(id: string): PipelineData | undefined {
  if (getStoredPipelineIndexEntry(id, 'user') === null) {
    if (readStoredPipelinePresence(id) === 'unreadable')
      throw new SharedAutomationInstallError(
        'The local workflow catalog could not be read. Try again.',
      );
    return undefined;
  }
  const loaded = getStoredPipelineBySource('user', id);
  if (!loaded.success || !loaded.data)
    throw new SharedAutomationInstallError(
      loaded.error ?? 'The previous bundled workflow could not be read.',
    );
  return loaded.data;
}

async function saveBundledPipeline(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
  installer: SharedAutomationInstaller,
  progress: InstallProgress,
  otherSchedulesRun: (pipelineId: string) => Promise<boolean>,
): Promise<string | undefined> {
  const { action } = request.share.automation;
  if (
    action.type !== 'worktree_pipeline' ||
    action.pipeline.source !== 'inline'
  )
    return undefined;
  const pipelineRef = action.pipeline;
  let content: PipelineData['content'];
  try {
    content = parsePipelineText(pipelineRef.rawPipeline);
  } catch (error) {
    throw new SharedAutomationInstallError(
      `The bundled workflow could not be parsed: ${errorText(error, 'Invalid workflow.')}`,
    );
  }
  const recordedId = existing?.installedFrom?.bundledPipelineLocalId;
  const previous =
    recordedId === undefined ? undefined : recordedPipeline(recordedId);
  const installedId =
    recordedId === undefined || !previous ? randomUUID() : recordedId;
  markDefinitionOwnerInFlight(installedId);
  if (!(await markUserPipelineInstalledCopy(installedId)))
    throw new SharedAutomationInstallError(
      "The app couldn't record that the bundled workflow was installed, so nothing was saved. Try again.",
    );
  if (recordedId !== undefined && previous) {
    const currentHash = hashPipelinePackageYaml(
      previous.rawContent ?? serializePipelineDocument(previous.content),
    );
    const recordedHash = existing?.installedFrom?.bundledPipelineContentHash;
    if (
      recordedHash !== undefined
        ? currentHash !== recordedHash
        : currentHash !== pipelineRef.pipelineContentHash
    )
      throw new SharedAutomationInstallError(
        AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE,
      );
    if (currentHash === pipelineRef.pipelineContentHash) return recordedId;
  }
  const overwrites =
    previous !== undefined &&
    recordedId !== undefined &&
    (await otherSchedulesRun(recordedId));
  let previousLog: WorkflowProvenanceLog | undefined;
  if (overwrites) {
    const metadata = await readUserPipelineMetadata(recordedId);
    if (!metadata)
      throw new SharedAutomationInstallError(
        backgroundExecutionDeniedMessage('unknown-provenance'),
      );
    previousLog = metadata.workflowProvenance;
  }
  const saved = await saveEditorPipeline(
    {
      ...(overwrites
        ? {
            id: recordedId,
            ...(previous.info.revision === undefined
              ? {}
              : { expectedRevision: previous.info.revision }),
          }
        : previous && recordedId !== undefined
          ? { stateFromPipelineId: recordedId }
          : {}),
      name: pipelineRef.name ?? content.name,
      description: content.description ?? '',
      icon: content.icon ?? '',
      content,
      rawContent: pipelineRef.rawPipeline,
    },
    'person',
    installer.provenance,
    undefined,
    undefined,
    previous ? undefined : installedId,
  );
  if (!saved.success || !saved.data)
    throw new SharedAutomationInstallError(
      saved.error ?? 'The bundled workflow could not be saved.',
    );
  progress.pipeline = overwrites
    ? {
        kind: 'overwritten',
        id: saved.data.id,
        revision: saved.data.revision,
        previous,
        previousLog,
      }
    : previous && recordedId !== undefined
      ? {
          kind: 'staged',
          id: saved.data.id,
          revision: saved.data.revision,
          predecessor: { id: recordedId, revision: previous.info.revision },
        }
      : { kind: 'created', id: saved.data.id, revision: saved.data.revision };
  return saved.data.id;
}

function notePackageInstall(
  progress: InstallProgress,
  saved: ScheduledActivity,
): (write: AutomationPackageInstallWrite) => void {
  return (write) => {
    progress.packageInstall = {
      schedule: saved,
      write,
    };
  };
}

async function installCapabilities(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
  saved: ScheduledActivity | undefined,
  progress: InstallProgress,
): Promise<void> {
  const capabilityPackage = request.share.automation.capabilityPackage;
  const localAutomationId = saved?.id;
  if (capabilityPackage) {
    if (!localAutomationId || !saved)
      throw new SharedAutomationInstallError(
        'The capability package could not be installed. Try again.',
      );
    const { action } = request.share.automation;
    const localContentHash =
      action.type === 'worktree_pipeline' &&
      (action.pipeline.source === 'inline' ||
        action.pipeline.source === 'packaged')
        ? action.pipeline.pipelineContentHash
        : hashPipelinePackageYaml(
            JSON.stringify({ name: saved.name, action: saved.action }),
          );
    if (request.source === 'curated')
      await assertCanopyCloudCapability(AUTOMATION_CATALOG_CAPABILITY);
    const onWrite = notePackageInstall(progress, saved);
    await installAutomationCapabilityPackage(
      {
        remoteId: request.share.id,
        localAutomationId,
        packageRef: capabilityPackage,
        localContentHash,
        ...(request.source !== 'shared' ? { source: request.source } : {}),
        ...(request.source === 'public' ? { publicShare: true } : {}),
      },
      { restoresOnFailure: true, onWrite },
    );
  } else if (existing?.installedFrom?.capabilityPackage !== undefined) {
    if (!localAutomationId || !saved)
      throw new SharedAutomationInstallError(
        'The capability package could not be removed. Try again.',
      );
    const onWrite = notePackageInstall(progress, saved);
    await removeAutomationCapabilityPackageInstall(localAutomationId, {
      restoresOnFailure: true,
      onWrite,
    });
  }
}

function shareOriginError(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
): string | null {
  const { share } = request;
  const { action, capabilityPackage } = share.automation;
  return validateAutomationInstalledFrom({
    remoteId: share.id,
    contentHash: share.contentHash,
    installedAt: existing?.installedFrom?.installedAt ?? request.installedAt,
    ...(request.source !== 'shared' ? { sourceKind: request.source } : {}),
    ...(action.type === 'worktree_pipeline' &&
    action.pipeline.source === 'inline'
      ? { bundledPipelineContentHash: action.pipeline.pipelineContentHash }
      : {}),
    ...(capabilityPackage ? { capabilityPackage } : {}),
  });
}

export interface AutomationPluginPinDeps {
  fetchShared(id: string): Promise<PinnedShareRead>;
  fetchPublic(id: string, contentHash: string): Promise<PinnedShareRead>;
  prepareRefs(refs: readonly PinnedShareablePluginRef[]): Promise<void>;
  refsNeedingPinnedInstall(
    refs: readonly ShareablePluginRef[],
  ): Promise<ShareablePluginRef[]>;
}

interface PinnedShareRead {
  readonly contentHash: string;
  readonly automation: unknown;
  readonly pipelinePluginPins?: unknown;
}

const productionPinDeps: AutomationPluginPinDeps = {
  async fetchShared(id) {
    const { getPinnedSharedAutomation } =
      await import('./canopy-server-client');
    return getPinnedSharedAutomation(id);
  },
  async fetchPublic(id, contentHash) {
    const { getPublicAutomationShareSnapshot } =
      await import('../canopy-cloud/public-share-client');
    return getPublicAutomationShareSnapshot(id, contentHash, {
      readPluginPins: true,
    });
  },
  async prepareRefs(refs) {
    const { prepareSharedImportRefs } =
      await import('../plugins/workspace-template-import');
    await prepareSharedImportRefs(refs);
  },
  async refsNeedingPinnedInstall(refs) {
    const { loadShareablePluginCatalog, refsNeedingPinnedInstall } =
      await import('../plugins/shareable-plugin-resolution');
    return loadShareablePluginCatalog().then(
      (catalog) => refsNeedingPinnedInstall(refs, catalog),
      () => [],
    );
  },
};

const SHARE_CHANGED =
  'The shared workflow changed. Refresh and review it before installing.';
const WORKFLOW_UNREADABLE = 'The shared workflow could not be read.';

export interface WorkflowPluginDefault {
  readonly ref: ShareablePluginRef;
  readonly required: boolean;
}

export function workflowPluginDefaultsFromYaml(
  rawPipeline: string,
  expectedHash: string,
): WorkflowPluginDefault[] | null {
  if (hashPipelinePackageYaml(rawPipeline) !== expectedHash) return null;
  let pipeline: ReturnType<typeof parsePipelineText>;
  try {
    pipeline = parsePipelineText(rawPipeline);
  } catch {
    return null;
  }
  const defaults: WorkflowPluginDefault[] = [];
  const collections: unknown = pipeline.plugin_collections;
  const collectionList: unknown[] = Array.isArray(collections)
    ? collections
    : [];
  for (const collection of collectionList) {
    const entries: unknown =
      typeof collection === 'object' &&
      collection !== null &&
      'defaults' in collection
        ? collection.defaults
        : undefined;
    const entryList: unknown[] = Array.isArray(entries) ? entries : [];
    for (const entry of entryList) {
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !('type' in entry) ||
        !('marketplace' in entry) ||
        !('plugin_name' in entry)
      )
        continue;
      let ref: ShareablePluginRef;
      try {
        ref = normalizeShareablePluginRef({
          type: entry.type,
          marketplace: entry.marketplace,
          plugin_name: entry.plugin_name,
        });
      } catch {
        continue;
      }
      if (
        (ref.type !== 'plugin' && ref.type !== 'claude_plugin') ||
        ref.marketplace.type !== 'github'
      )
        continue;
      defaults.push({
        ref,
        required: 'required' in entry && entry.required === true,
      });
    }
  }
  return defaults;
}

function workflowShareDefaults(
  document: SharedAutomationDocument,
  packagedYaml?: string,
): WorkflowPluginDefault[] | null {
  const { action } = document;
  if (action.type !== 'worktree_pipeline') return [];
  const { pipeline } = action;
  if (pipeline.source === 'inline')
    return workflowPluginDefaultsFromYaml(
      pipeline.rawPipeline,
      pipeline.pipelineContentHash,
    );
  if (pipeline.source === 'packaged' && packagedYaml !== undefined)
    return workflowPluginDefaultsFromYaml(
      packagedYaml,
      pipeline.pipelineContentHash,
    );
  return [];
}

export async function workflowPluginPins(
  document: SharedAutomationDocument,
  pinRefs: (
    refs: readonly ShareablePluginRef[],
  ) => Promise<PinnedShareablePluginRef[]>,
  packagedYaml?: string,
): Promise<PinnedShareablePluginRef[] | undefined> {
  const defaults = workflowShareDefaults(document, packagedYaml);
  if (defaults === null || defaults.length === 0) return undefined;
  const byKey = new Map<string, ShareablePluginRef>();
  for (const { ref } of defaults) byKey.set(getShareablePluginRefKey(ref), ref);
  const pinned = await pinRefs(Array.from(byKey.values())).catch(() => []);
  const pins = validatePipelinePluginPins(
    pinned.filter((ref) => 'revision' in ref && ref.revision !== undefined),
  );
  return pins.ok && pins.value.length > 0 ? pins.value : undefined;
}

async function requiredDefaultsToInstall(
  defaults: readonly WorkflowPluginDefault[],
  deps: AutomationPluginPinDeps,
): Promise<ShareablePluginRef[]> {
  const required = defaults.flatMap(({ ref, required: isRequired }) =>
    isRequired ? [ref] : [],
  );
  return required.length === 0 ? [] : deps.refsNeedingPinnedInstall(required);
}

async function installBoundWorkflowPins(
  share: {
    readonly source: 'shared' | 'public';
    readonly id: string;
    readonly contentHash: string;
  },
  needed: readonly ShareablePluginRef[],
  isReviewed: (current: SharedAutomationDocument) => boolean,
  deps: AutomationPluginPinDeps,
): Promise<void> {
  const fetched =
    share.source === 'public'
      ? await deps.fetchPublic(share.id, share.contentHash)
      : await deps.fetchShared(share.id);
  const current = validateSharedAutomationDocument(fetched.automation);
  if (
    fetched.contentHash !== share.contentHash ||
    !current.ok ||
    !isReviewed(current.document)
  )
    throw new SharedAutomationInstallError(SHARE_CHANGED);
  const pins = validatePipelinePluginPins(fetched.pipelinePluginPins ?? []);
  if (!pins.ok) return;
  const allowed = new Set(needed.flatMap(equivalentShareablePluginRefKeys));
  const refs = pins.value.filter((pin) =>
    allowed.has(getShareablePluginRefKey(pin)),
  );
  if (refs.length > 0) await deps.prepareRefs(refs);
}

async function installWorkflowPluginPins(
  request: InstallSharedAutomationRequest,
  reviewed: SharedAutomationDocument,
  deps: AutomationPluginPinDeps,
): Promise<void> {
  const reviewedAction = reviewed.action;
  if (
    request.source === 'curated' ||
    reviewedAction.type !== 'worktree_pipeline' ||
    reviewedAction.pipeline.source !== 'inline'
  )
    return;
  const defaults = workflowShareDefaults(reviewed);
  if (defaults === null)
    throw new SharedAutomationInstallError(WORKFLOW_UNREADABLE);
  const needed = await requiredDefaultsToInstall(defaults, deps);
  if (needed.length === 0) return;
  const reviewedHash = reviewedAction.pipeline.pipelineContentHash;
  await installBoundWorkflowPins(
    {
      source: request.source,
      id: request.share.id,
      contentHash: request.share.contentHash,
    },
    needed,
    ({ action }) =>
      action.type === 'worktree_pipeline' &&
      action.pipeline.source === 'inline' &&
      action.pipeline.pipelineContentHash === reviewedHash,
    deps,
  );
}

export interface PackagedWorkflowPinInput {
  readonly remoteId: string;
  readonly source: 'shared' | 'public' | 'curated';
  readonly shareContentHash?: string;
  readonly packageDigest: string;
  readonly action?: {
    readonly rawPipeline: string;
    readonly pipelineContentHash: string;
  };
}

export async function installPackagedWorkflowPluginPins(
  input: PackagedWorkflowPinInput,
  deps: AutomationPluginPinDeps = productionPinDeps,
): Promise<void> {
  const { source, shareContentHash, action, packageDigest } = input;
  if (
    source === 'curated' ||
    shareContentHash === undefined ||
    action === undefined
  )
    return;
  const defaults = workflowPluginDefaultsFromYaml(
    action.rawPipeline,
    action.pipelineContentHash,
  );
  if (defaults === null)
    throw new SharedAutomationInstallError(WORKFLOW_UNREADABLE);
  const needed = await requiredDefaultsToInstall(defaults, deps);
  if (needed.length === 0) return;
  await installBoundWorkflowPins(
    { source, id: input.remoteId, contentHash: shareContentHash },
    needed,
    (current) =>
      current.action.type === 'worktree_pipeline' &&
      current.action.pipeline.source === 'packaged' &&
      current.action.pipeline.key === SHARED_AUTOMATION_ACTION_PIPELINE_KEY &&
      current.action.pipeline.pipelineContentHash ===
        action.pipelineContentHash &&
      current.capabilityPackage?.digest === packageDigest,
    deps,
  );
}

function pluginKeys(refs: readonly PinnedShareablePluginRef[]): string {
  return JSON.stringify(refs.map(getShareablePluginRefKey).sort());
}

export async function installAutomationPluginPins(
  request: InstallSharedAutomationRequest,
  deps: AutomationPluginPinDeps = productionPinDeps,
): Promise<void> {
  if (request.source === 'curated') return;
  const reviewed = validateSharedAutomationDocument(request.share.automation);
  if (!reviewed.ok) return;
  const reviewedAction = reviewed.document.action;
  if (reviewedAction.type === 'worktree_pipeline')
    return installWorkflowPluginPins(request, reviewed.document, deps);
  if (
    !reviewedAction.plugins.some(
      (ref) =>
        (ref.type === 'plugin' || ref.type === 'claude_plugin') &&
        ref.marketplace.type === 'github',
    )
  )
    return;
  const fetched =
    request.source === 'public'
      ? await deps.fetchPublic(request.share.id, request.share.contentHash)
      : await deps.fetchShared(request.share.id);
  const pinned = validateSharedAutomationDocument(fetched.automation, {
    keepPluginPins: true,
  });
  if (!pinned.ok || fetched.contentHash !== request.share.contentHash)
    throw new SharedAutomationInstallError(SHARE_CHANGED);
  const pinnedAction = pinned.document.action;
  const unpinnedAction = automationForReader(pinned.document, 1).action;
  if (
    pinnedAction.type === 'worktree_pipeline' ||
    unpinnedAction.type === 'worktree_pipeline' ||
    pluginKeys(unpinnedAction.plugins) !== pluginKeys(reviewedAction.plugins)
  )
    throw new SharedAutomationInstallError(SHARE_CHANGED);
  const refs = pinnedAction.plugins.filter(
    (ref) => 'revision' in ref && ref.revision !== undefined,
  );
  if (refs.length > 0) await deps.prepareRefs(refs);
}

export type InstallLeftOff = NonNullable<
  Extract<InstallSharedAutomationResponse, { ok: true }>['leftOff']
>;

const DISPLAY_PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,99}$/;
const DISPLAY_MARKETPLACE = /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/;
const NAMED_MISSING_PLUGINS = 3;

async function productionMissingHere(
  refs: readonly ShareablePluginRef[],
): Promise<RequiredPluginMissingHere[]> {
  const { loadStrictPluginCatalog, requiredPluginsMissingHere } =
    await import('../plugins/shareable-plugin-resolution');
  return requiredPluginsMissingHere(refs, await loadStrictPluginCatalog());
}

export async function enableRefusalLeftOff(
  share: InstallSharedAutomationRequest['share'],
  refusal: string,
  missingHere: (
    refs: readonly ShareablePluginRef[],
  ) => Promise<readonly RequiredPluginMissingHere[]> = productionMissingHere,
  packagedYaml?: string,
): Promise<InstallLeftOff | null> {
  if (refusal !== backgroundExecutionDeniedMessage('missing-dependency'))
    return null;
  const reviewed = validateSharedAutomationDocument(share.automation);
  if (!reviewed.ok) return null;
  const defaults = workflowShareDefaults(reviewed.document, packagedYaml);
  if (defaults === null) return null;
  const required = defaults.flatMap(({ ref, required: isRequired }) =>
    isRequired ? [ref] : [],
  );
  if (required.length === 0) return null;
  let missing: readonly RequiredPluginMissingHere[];
  try {
    missing = await missingHere(required);
  } catch {
    return null;
  }
  if (missing.length === 0) return null;
  const named = missing.flatMap(
    ({ pluginName, marketplace, marketplaceAdded }) =>
      marketplace !== undefined &&
      DISPLAY_PLUGIN_NAME.test(pluginName) &&
      DISPLAY_MARKETPLACE.test(marketplace)
        ? [{ pluginName, marketplace, marketplaceAdded }]
        : [],
  );
  return {
    missingPlugins: named.slice(0, NAMED_MISSING_PLUGINS),
    missingCount: missing.length,
  };
}

function packagedActionYaml(
  bindings: InstallSharedAutomationBindings,
): string | undefined {
  const local = bindings.pipelineDependencies?.find(
    ({ key }) => key === SHARED_AUTOMATION_ACTION_PIPELINE_KEY,
  );
  if (local === undefined) return undefined;
  const loaded = getStoredPipelineBySource('user', local.localPipelineId);
  if (!loaded.success || !loaded.data) return undefined;
  return (
    loaded.data.rawContent ?? serializePipelineDocument(loaded.data.content)
  );
}

async function runInstall(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
  installer: SharedAutomationInstaller,
  service: AutomationsService,
  progress: InstallProgress,
): Promise<InstallSharedAutomationResponse> {
  const bindings: InstallSharedAutomationBindings = { ...request.bindings };
  delete bindings.bundledPipelineLocalId;
  await installAutomationPluginPins(request);
  const bundledId = await saveBundledPipeline(
    request,
    existing,
    installer,
    progress,
    async (pipelineId) =>
      pipelineSchedules(await service.allActivities(), pipelineId).some(
        (activity) => activity.id !== existing?.id,
      ),
  );
  if (bundledId !== undefined) bindings.bundledPipelineLocalId = bundledId;
  const origin =
    request.source === 'shared' ? undefined : { sourceKind: request.source };
  let response: AutomationMutationResponse;
  if (existing) {
    const built = buildApplyUpdateRequest(
      request.share,
      existing,
      bindings,
      request.installedAt,
      origin,
    );
    if (!built.ok) throw new SharedAutomationInstallError(built.error);
    const installedFromError = validateAutomationInstalledFrom(
      built.request.installedFrom,
    );
    if (installedFromError)
      throw new SharedAutomationInstallError(installedFromError);
    const staged = progress.pipeline;
    if (
      staged?.kind === 'staged' &&
      currentRevision(staged.predecessor.id) !== staged.predecessor.revision
    )
      throw new SharedAutomationInstallError(
        AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE,
      );
    response = await updateAutomationFromForm(
      built.request,
      service,
      installer,
    );
  } else {
    const built = buildInstallAutomationRequest(
      request.share,
      bindings,
      request.installedAt,
      origin,
    );
    if (!built.ok) throw new SharedAutomationInstallError(built.error);
    response = await createAutomationFromForm(
      built.request,
      service,
      installer,
    );
  }
  if (!response.ok) throw new SharedAutomationInstallError(response.error);
  await installCapabilities(request, existing, response.activity, progress);
  const localAutomationId = response.activity?.id;
  let leftOff: InstallLeftOff | null = null;
  if (!existing && localAutomationId && request.leaveDisabled !== true) {
    const enabled = await updateAutomationFromForm(
      { id: localAutomationId, enabled: true },
      service,
      installer,
    );
    if (!enabled.ok) {
      const refusal = enabled.error.trim();
      leftOff = await enableRefusalLeftOff(
        request.share,
        refusal,
        productionMissingHere,
        packagedActionYaml(request.bindings),
      );
      if (leftOff === null)
        throw new SharedAutomationInstallError(refusal, true);
    } else response = enabled;
  }
  const automationId = localAutomationId ?? existing?.id;
  if (automationId === undefined)
    throw new SharedAutomationInstallError('Installation failed.');
  return {
    ok: true,
    automationId,
    outcome: existing ? 'updated' : 'installed',
    ...(response.activity ? { activity: response.activity } : {}),
    ...(leftOff !== null ? { leftOff } : {}),
  };
}

type RollbackFailure = { part: 'workflow' | 'schedule'; message: string };

async function putPackagePinBack(
  progress: InstallProgress,
): Promise<string | null> {
  const packageInstall = progress.packageInstall;
  if (!packageInstall) return null;
  const owner = {
    kind: 'automation' as const,
    localAutomationId: packageInstall.schedule.id,
  };
  const { previous, wrote, refused } = packageInstall.write;
  try {
    if (
      !refused &&
      (await restorePackageInstallInDaemon(owner, wrote, previous))
    )
      return null;
    if (await restorePackageInstallInDaemon(owner, previous, previous))
      return null;
    return 'the automation was given another package install since this update wrote it.';
  } catch (error) {
    return errorText(error, 'Unknown rollback error.');
  }
}

const sharedUpdates = new KeyedAsyncLock();

const HELD_OFF_RETRY_MS = [1_000, 5_000, 15_000, 60_000] as const;

async function turnHeldScheduleOff(
  saved: ScheduledActivity,
  pipelineIds: ReadonlySet<string>,
  release: () => Promise<void>,
  service: AutomationsService,
  installer: SharedAutomationInstaller,
): Promise<RollbackFailure> {
  const { id } = saved;
  let ownDisabled: ScheduledActivity | undefined;
  const isRevision = (
    revision: ScheduledActivity,
    current: ScheduledActivity,
  ): boolean =>
    current.updatedAt === revision.updatedAt ||
    onlyRunSettled(revision, current);
  const saveOff = async (): Promise<
    { ok: true; superseded?: boolean } | { ok: false; error: string }
  > => {
    const activities = await service.allActivities();
    const current = activities.find((activity) => activity.id === id);
    if (!current) {
      await clearScheduleDisabledByFailedRollback(id);
      return { ok: true };
    }
    const alreadyOff =
      ownDisabled !== undefined &&
      !current.enabled &&
      isRevision(ownDisabled, current);
    if (!alreadyOff && !isRevision(saved, current)) {
      const pin = await findCapabilityPackageInstallByOwner(getDataDir(), {
        kind: 'automation',
        localAutomationId: id,
      });
      const required = current.installedFrom?.capabilityPackage;
      const repaired = required
        ? pin?.packageDigest === required.digest &&
          pin.originExternalId === current.installedFrom?.remoteId
        : pin === null;
      if (repaired) await clearScheduleDisabledByFailedRollback(id);
      return repaired
        ? { ok: true, superseded: true }
        : { ok: false, error: SCHEDULE_CHANGED_DURING_INSTALL };
    }
    let disabledSnapshot: ScheduledActivity;
    if (alreadyOff) {
      disabledSnapshot = current;
    } else {
      await noteScheduleDisabledByFailedRollback(current, pipelineIds, {
        pending: true,
      }).catch((error: unknown) => {
        logMainProcessWarn(
          '[automations] Could not record a failed update hold before turning the schedule off',
          error,
        );
      });
      const disable = newScheduleInstall(installer.provenance);
      trackInstallSchedule(disable, current, false);
      const off = await runInScheduleInstall(disable, () =>
        updateAutomationFromForm({ id, enabled: false }, service, installer),
      );
      if (!off.ok) return { ok: false, error: off.error };
      disabledSnapshot = off.activity ?? { ...current, enabled: false };
      ownDisabled = disabledSnapshot;
    }
    await noteScheduleDisabledByFailedRollback(disabledSnapshot, pipelineIds);
    const siblings = new Map<string, ScheduledActivity>();
    for (const pid of pipelineIds) {
      for (const sibling of pipelineSchedules(activities, pid)) {
        if (sibling.id !== id && sibling.enabled)
          siblings.set(sibling.id, sibling);
      }
    }
    for (const sibling of siblings.values()) {
      const disableSibling = newScheduleInstall(installer.provenance);
      trackInstallSchedule(disableSibling, sibling, false);
      const siblingOff = await runInScheduleInstall(disableSibling, () =>
        updateAutomationFromForm(
          { id: sibling.id, enabled: false },
          service,
          installer,
        ),
      );
      if (!siblingOff.ok) return { ok: false, error: siblingOff.error };
    }
    return { ok: true };
  };
  const first = await saveOff().catch((error: unknown) => ({
    ok: false as const,
    error: errorText(error, 'Unknown rollback error.'),
  }));
  if (first.ok) {
    await release();
    return {
      part: 'schedule',
      message: first.superseded
        ? SCHEDULE_CHANGED_DURING_INSTALL
        : 'The schedule was turned off: its package install could not be put back.',
    };
  }
  outsideScheduleInstall(() => {
    const retry = (attempt: number): void => {
      const wait =
        HELD_OFF_RETRY_MS[Math.min(attempt, HELD_OFF_RETRY_MS.length - 1)];
      const timer = setTimeout(() => {
        void sharedUpdates
          .run(id, saveOff)
          .catch(() => ({ ok: false as const }))
          .then((saved) => {
            if (saved.ok) void release();
            else retry(attempt + 1);
          });
      }, wait);
      timer.unref?.();
    };
    retry(0);
  });
  return {
    part: 'schedule',
    message: `The schedule is held off until it can be saved off: ${first.error}`,
  };
}

async function saveUndoHolds(
  schedules: readonly ScheduledActivity[],
  existing: ScheduledActivity | undefined,
  pipelineIds: ReadonlySet<string>,
  service: AutomationsService,
): Promise<void> {
  try {
    const saved = await service.allActivities().catch(() => []);
    await saveScheduleUndoHolds(
      schedules.map((schedule) => ({
        current: saved.find(({ id }) => id === schedule.id) ?? schedule,
        ...(existing?.id === schedule.id && { undone: existing }),
      })),
      pipelineIds,
    );
  } catch (error) {
    logMainProcessWarn(
      '[automations] Could not save the hold of an update that is being undone',
      error,
    );
  }
}

async function keepUndoHolds(
  schedules: readonly ScheduledActivity[],
  service: AutomationsService,
): Promise<void> {
  const saved = await service.allActivities().catch(() => undefined);
  for (const { id } of schedules) {
    const current = saved?.find((schedule) => schedule.id === id);
    if (current || !saved) keepScheduleUndoHold(id, current);
  }
}

async function putEarlierHoldBack(
  earlier: EarlierRollbackHold,
  existing: ScheduledActivity,
  service: AutomationsService,
  transaction: ScheduleInstallTransaction,
): Promise<void> {
  const current = (await service.allActivities()).find(
    ({ id }) => id === existing.id,
  );
  if (!current || !isInstallScheduleCurrent(transaction, current)) return;
  await noteScheduleDisabledByFailedRollback(current, earlier.pipelineIds, {
    pending: earlier.pending,
  });
}

async function rollBack(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
  installer: SharedAutomationInstaller,
  service: AutomationsService,
  transaction: ScheduleInstallTransaction,
  progress: InstallProgress,
): Promise<RollbackFailure[]> {
  transaction.rollingBack = true;
  const revisions = new Map<string, ScheduledActivity>();
  if (existing) revisions.set(existing.id, existing);
  const saved = progress.packageInstall?.schedule;
  if (saved) revisions.set(saved.id, saved);
  const pipelineIds = new Set<string>();
  if (progress.pipeline) pipelineIds.add(progress.pipeline.id);
  for (const schedule of revisions.values()) {
    if (schedule.installedFrom?.bundledPipelineLocalId)
      pipelineIds.add(schedule.installedFrom.bundledPipelineLocalId);
    const userPipelineId = scheduledUserPipelineId(schedule);
    if (userPipelineId) pipelineIds.add(userPipelineId);
  }
  const holds = Array.from(revisions.values(), (schedule) => {
    const releaseHere = holdScheduleFailClosed(schedule.id, pipelineIds);
    return {
      schedule,
      release: async (): Promise<void> => {
        await removeScheduleUndoHold(schedule.id);
        releaseHere();
      },
    };
  });
  const heldSchedules = holds.map(({ schedule }) => schedule);
  let keepHolds = false;
  let undone = false;
  try {
    await saveUndoHolds(heldSchedules, existing, pipelineIds, service);
    const pin = await putPackagePinBack(progress);
    if (pin === null) {
      const failures = await undoInstallWrites(
        request,
        existing,
        installer,
        service,
        transaction,
        progress,
      );
      undone = failures.length === 0;
      if (undone && existing && progress.earlierHold)
        await putEarlierHoldBack(
          progress.earlierHold,
          existing,
          service,
          transaction,
        ).catch((error: unknown) => {
          logMainProcessWarn(
            '[automations] Could not put back the hold of an earlier update',
            error,
          );
        });
      return failures;
    }
    keepHolds = true;
    const failures: RollbackFailure[] = [
      {
        part: 'schedule',
        message: `The capability package install was not put back: ${pin}`,
      },
    ];
    for (const { schedule, release } of holds)
      failures.push(
        await turnHeldScheduleOff(
          schedule,
          pipelineIds,
          release,
          service,
          installer,
        ),
      );
    return failures;
  } finally {
    if (!keepHolds) {
      if (!undone) await keepUndoHolds(heldSchedules, service);
      for (const { release } of holds) await release();
    }
  }
}

async function undoInstallWrites(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
  installer: SharedAutomationInstaller,
  service: AutomationsService,
  transaction: ScheduleInstallTransaction,
  progress: InstallProgress,
): Promise<RollbackFailure[]> {
  const failures: RollbackFailure[] = [];
  const pipeline = progress.pipeline;
  let keepCreatedPipeline = false;
  if (pipeline?.kind === 'created') {
    const removed = await deleteUserPipeline(
      pipeline.id,
      pipeline.revision ?? null,
    ).catch(() => undefined);
    keepCreatedPipeline = removed?.revisionRefused === true;
  } else if (
    pipeline?.kind === 'overwritten' &&
    currentRevision(pipeline.id) === pipeline.revision
  ) {
    const { info, content, rawContent } = pipeline.previous;
    const restored = await saveEditorPipeline(
      {
        id: pipeline.id,
        ...(pipeline.revision === undefined
          ? {}
          : { expectedRevision: pipeline.revision }),
        name: info.name,
        description: info.description ?? '',
        icon: info.icon ?? '',
        content,
        ...(rawContent !== undefined ? { rawContent } : {}),
      },
      'person',
      undefined,
      { log: pipeline.previousLog },
    ).catch((error: unknown) => ({
      success: false as const,
      error: errorText(error, 'Unknown rollback error.'),
    }));
    if (!restored.success)
      failures.push({
        part: 'workflow',
        message:
          restored.error ?? 'The previous bundled workflow was not saved.',
      });
  }
  for (const createdId of installCreatedScheduleIds(transaction)) {
    await service
      .delete(
        {
          id: createdId,
          ...(keepCreatedPipeline ? { keepPipeline: true } : {}),
        },
        (current) =>
          Promise.resolve(isInstallScheduleCurrent(transaction, current)),
        undefined,
        null,
      )
      .catch(() => undefined);
  }
  for (const before of installWrittenSchedules(transaction)) {
    if (!existing || before.id !== existing.id) {
      const renamed = await updateAutomationFromForm(
        { id: before.id, name: before.name },
        service,
        installer,
      ).catch((error: unknown) => ({
        ok: false as const,
        error: errorText(error, 'Unknown rollback error.'),
      }));
      if (!renamed.ok && renamed.error !== SCHEDULE_CHANGED_DURING_INSTALL)
        failures.push({ part: 'schedule', message: renamed.error });
      continue;
    }
    try {
      const restored = await updateAutomationFromForm(
        {
          id: existing.id,
          name: existing.name,
          schedule: existing.schedule,
          action: sharedUpdateRollbackAction(existing),
          enabled: existing.enabled,
          ...(existing.ifCommand !== undefined ||
          request.bindings.approvedRunCondition !== undefined
            ? { ifCommand: existing.ifCommand ?? '' }
            : {}),
          ...(existing.targetRequirement !== undefined ||
          request.share.automation.targetRequirement !== undefined
            ? { targetRequirement: existing.targetRequirement ?? null }
            : {}),
          installedFrom: existing.installedFrom,
        },
        service,
        installer,
      );
      if (!restored.ok) {
        if (restored.error !== SCHEDULE_CHANGED_DURING_INSTALL)
          throw new Error(restored.error);
      } else if (existing.enabled && restored.activity?.enabled === false) {
        const reenabled = await updateAutomationFromForm(
          { id: existing.id, enabled: true },
          service,
          installer,
        );
        if (
          !reenabled.ok &&
          reenabled.error !== SCHEDULE_CHANGED_DURING_INSTALL
        )
          throw new Error(reenabled.error);
      }
    } catch (error) {
      failures.push({
        part: 'schedule',
        message: errorText(error, 'Unknown rollback error.'),
      });
    }
  }
  if (pipeline?.kind === 'staged') {
    const discarded = await discardStagedAutomationWorkflow(
      pipeline.id,
      pipeline.revision,
      service,
    ).catch((error: unknown) => ({
      success: false as const,
      error: errorText(error, 'Unknown rollback error.'),
    }));
    if (!discarded.success)
      failures.push({
        part: 'workflow',
        message: discarded.error ?? 'The staged workflow could not be removed.',
      });
  }
  return failures;
}

export async function installSharedAutomation(
  request: InstallSharedAutomationRequest,
  installer: SharedAutomationInstaller,
  service: AutomationsService = getAutomationsService(),
): Promise<InstallSharedAutomationResponse> {
  const install = (): Promise<InstallSharedAutomationResponse> =>
    installSharedCopy(request, installer, service);
  return request.existingAutomationId === undefined
    ? install()
    : sharedUpdates.run(request.existingAutomationId, install);
}

async function installSharedCopy(
  request: InstallSharedAutomationRequest,
  installer: SharedAutomationInstaller,
  service: AutomationsService,
): Promise<InstallSharedAutomationResponse> {
  const transaction = newScheduleInstall(installer.provenance);
  return runInScheduleInstall(transaction, async () => {
    const existing =
      request.existingAutomationId === undefined
        ? undefined
        : await installedCopy(service, request.existingAutomationId);
    if (request.existingAutomationId !== undefined && !existing)
      return { ok: false, error: 'Activity not found.' };
    const originError = shareOriginError(request, existing);
    if (originError !== null) return { ok: false, error: originError };
    if (
      existing &&
      request.reviewedConfiguration !== undefined &&
      automationConfigurationRevision(existing) !==
        request.reviewedConfiguration
    )
      return { ok: false, error: SHARED_UPDATE_COPY_CHANGED };
    if (existing) trackInstallSchedule(transaction, existing, false);
    const progress: InstallProgress = {
      earlierHold: existing && (await earlierRollbackHold(existing)),
    };
    try {
      const installed = await runInstall(
        request,
        existing,
        installer,
        service,
        progress,
      );
      if (existing) await clearScheduleDisabledByFailedRollback(existing.id);
      return installed;
    } catch (error) {
      if (error instanceof UnconfirmedAutomationCommit) throw error;
      const failures = await rollBack(
        request,
        existing,
        installer,
        service,
        transaction,
        progress,
      );
      return {
        ok: false,
        error: errorText(error, 'Installation failed.'),
        ...(error instanceof SharedAutomationInstallError && error.enableRefused
          ? { enableRefused: true as const }
          : {}),
        ...(failures.length > 0 ? { rollbackFailures: failures } : {}),
      };
    }
  });
}
