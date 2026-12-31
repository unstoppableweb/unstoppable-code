import type {
  AutomationMutationResponse,
  InstallSharedAutomationRequest,
  InstallSharedAutomationResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE,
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
import { saveEditorPipeline } from '../pipelines/pipeline-handlers';
import { readUserPipelineMetadata } from '../pipelines/pipeline-local-metadata-store';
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
  holdScheduleFailClosed,
  noteScheduleDisabledByFailedRollback,
  onlyRunSettled,
} from './schedule-fail-closed-hold';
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

/** Who installs: the person at this computer or a Remote Control caller. */
export type SharedAutomationInstaller = FormSaveCaller & {
  readonly provenance: WorkflowProvenanceAuthor;
};

/** A failed install's message, and what its rollback could not restore. */
export class SharedAutomationInstallError extends Error {
  constructor(
    message: string,
    readonly enableRefused = false,
  ) {
    super(message);
  }
}

/** The bundled workflow the install saved, and what puts it back. */
type SavedBundledPipeline =
  | { kind: 'created'; id: string; revision: number | undefined }
  | {
      kind: 'overwritten';
      id: string;
      revision: number | undefined;
      previous: PipelineData;
      previousLog: WorkflowProvenanceLog | undefined;
    };

interface InstallProgress {
  pipeline?: SavedBundledPipeline;
  /**
   * The automation's install ledger write as last sent: the row it replaced
   * under the ledger lock (`previous`, read at write time, compare-and-swap)
   * and the row it sent (`wrote`, null: a removal). Absent: nothing was
   * sent. Rollback swaps `previous` back only while the ledger still holds
   * `wrote`, so it never overwrites a pin a concurrent update wrote, and
   * restores the schedule and workflow only once that is confirmed
   * (CAN-9910).
   */
  packageInstall?: {
    readonly schedule: ScheduledActivity;
    readonly write: AutomationPackageInstallWrite;
  };
}

/** The installed copy as the install dialog shows it (CAN-6065). */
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

/** The stored revision of a local workflow, to leave a newer save alone. */
function currentRevision(id: string): number | undefined {
  const loaded = getStoredPipelineBySource('user', id);
  return loaded.success ? loaded.data?.info.revision : undefined;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/**
 * The workflow an installed copy recorded, or undefined only when it is truly
 * gone. One still listed but unreadable, or a list that cannot say, refuses,
 * so the update never saves a second workflow beside the person's own.
 */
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

/**
 * Saves an inline bundled workflow as a local `user` pipeline. An update
 * rewrites the one the copy recorded, only while its bytes are the ones the
 * last install wrote, at the revision they were read at.
 */
async function saveBundledPipeline(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
  installer: SharedAutomationInstaller,
  progress: InstallProgress,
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
  if (recordedId !== undefined && previous) {
    const currentHash = hashPipelinePackageYaml(
      previous.rawContent ?? serializePipelineDocument(previous.content),
    );
    const recordedHash = existing?.installedFrom?.bundledPipelineContentHash;
    // An older record without the hash is overwritten only when its bytes
    // already equal the incoming ones, so a recipient's edit is never lost.
    if (
      recordedHash !== undefined
        ? currentHash !== recordedHash
        : currentHash !== pipelineRef.pipelineContentHash
    )
      throw new SharedAutomationInstallError(
        AUTOMATION_PIPELINE_LOCAL_CHANGES_MESSAGE,
      );
  }
  let previousLog: WorkflowProvenanceLog | undefined;
  if (previous && recordedId !== undefined) {
    const metadata = await readUserPipelineMetadata(recordedId);
    if (!metadata)
      throw new SharedAutomationInstallError(
        backgroundExecutionDeniedMessage('unknown-provenance'),
      );
    previousLog = metadata.workflowProvenance;
  }
  const saved = await saveEditorPipeline(
    {
      ...(previous && recordedId !== undefined
        ? {
            id: recordedId,
            ...(previous.info.revision === undefined
              ? {}
              : { expectedRevision: previous.info.revision }),
          }
        : {}),
      name: pipelineRef.name ?? content.name,
      description: content.description ?? '',
      icon: content.icon ?? '',
      content,
      rawContent: pipelineRef.rawPipeline,
    },
    'person',
    installer.provenance,
  );
  if (!saved.success || !saved.data)
    throw new SharedAutomationInstallError(
      saved.error ?? 'The bundled workflow could not be saved.',
    );
  progress.pipeline =
    previous && recordedId !== undefined
      ? {
          kind: 'overwritten',
          id: saved.data.id,
          revision: saved.data.revision,
          previous,
          previousLog,
        }
      : { kind: 'created', id: saved.data.id, revision: saved.data.revision };
  return saved.data.id;
}

/** The hook that records each package write the install sends. */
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

/**
 * The origin fields the install copies from the share into `installedFrom`,
 * checked as `automations:update` and `automations:create` check them, so a
 * malformed origin is refused before anything is written or fetched.
 */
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

/** CAN-10044 rule A5: where an install reads plugin pins and installs them. */
export interface AutomationPluginPinDeps {
  fetchShared(id: string): Promise<PinnedShareRead>;
  fetchPublic(id: string, contentHash: string): Promise<PinnedShareRead>;
  prepareRefs(refs: readonly PinnedShareablePluginRef[]): Promise<void>;
  /** CAN-10044 rule B4a: which required workflow defaults may be installed. */
  refsNeedingPinnedInstall(
    refs: readonly ShareablePluginRef[],
  ): Promise<ShareablePluginRef[]>;
}

/** A share as main's pin-reading refetch reads it. */
interface PinnedShareRead {
  readonly contentHash: string;
  readonly automation: unknown;
  /** CAN-10044 rule B4b: a workflow's pins, beside its document (4e web). */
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
    // A catalog that can't be read adds nothing: the install goes on as
    // before (rule B4a's failure model).
    return loadShareablePluginCatalog().then(
      (catalog) => refsNeedingPinnedInstall(refs, catalog),
      () => [],
    );
  },
};

const SHARE_CHANGED =
  'The shared workflow changed. Refresh and review it before installing.';
const WORKFLOW_UNREADABLE = 'The shared workflow could not be read.';

/** A workflow plugin default as a portable ref, and whether it's required. */
export interface WorkflowPluginDefault {
  readonly ref: ShareablePluginRef;
  readonly required: boolean;
}

/**
 * CAN-10044 rules B3, B4b and C0, in one place: the GitHub `plugin` and
 * `claude_plugin` defaults of a workflow's YAML, from every collection.
 * `null` when the text doesn't hash to `expectedHash` or doesn't parse.
 */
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
  // The parser doesn't check `plugin_collections`: an entry of another shape
  // is skipped, as a run would find nothing to match for it.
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

/**
 * CAN-10044 rules B3 and C1: the defaults of a workflow share's own YAML. An
 * inline workflow carries its YAML; a packaged one's is `packagedYaml`, the
 * text the caller read for the package's `action` pipeline. Either must hash
 * to the document's `pipelineContentHash` (`null` otherwise); none for any
 * other share.
 */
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

/**
 * CAN-10044 rules B3 and C1: the pins a workflow share publishes beside its
 * document: each GitHub default of its own YAML (inline, or the packaged
 * `action` pipeline's `packagedYaml`) at the commit `pinRefs` (this
 * computer's catalog) agrees on. None when the YAML can't be read or doesn't
 * match the document, nothing agrees, or the list isn't valid; a renderer
 * never supplies a pin.
 */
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

/** The required defaults rule B4a lets an install download (none: []). */
async function requiredDefaultsToInstall(
  defaults: readonly WorkflowPluginDefault[],
  deps: AutomationPluginPinDeps,
): Promise<ShareablePluginRef[]> {
  const required = defaults.flatMap(({ ref, required: isRequired }) =>
    isRequired ? [ref] : [],
  );
  return required.length === 0 ? [] : deps.refsNeedingPinnedInstall(required);
}

/**
 * CAN-10044 rules B4b and C3, in one place: refetches the reviewed share as
 * a reader of pins, refuses it unless it is still the reviewed one (its
 * content hash, and `isReviewed` for its document), and installs only the
 * pins of the `needed` defaults' keys. An older web's answer (no pins) or an
 * invalid list installs nothing.
 */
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

/**
 * CAN-10044 rule B4b: installs the pinned commit of each required GitHub
 * default of the reviewed inline workflow that rule B4a lets this install
 * download, or refuses the install, before anything is written. Pins come
 * only from main's refetch of the reviewed share, and only for those
 * defaults' keys; a default the share doesn't pin is left as today.
 */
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

/** What Stage A knows when it installs a packaged workflow's pins. */
export interface PackagedWorkflowPinInput {
  readonly remoteId: string;
  readonly source: 'shared' | 'public' | 'curated';
  /** The reviewed share's content hash; absent from an older caller. */
  readonly shareContentHash?: string;
  /** The verified package's digest. */
  readonly packageDigest: string;
  /** The package's `action` pipeline, read and hash-checked from it. */
  readonly action?: {
    readonly rawPipeline: string;
    readonly pipelineContentHash: string;
  };
}

/**
 * CAN-10044 rule C3: Stage A's pin step for a packaged workflow share. The
 * defaults come from the package's own `action` YAML; the refetched share
 * must still be the reviewed one (content hash), name that pipeline as its
 * packaged action and carry this package. Curated shares, an older caller
 * without the share's content hash, and a package without an `action`
 * pipeline do nothing, as before.
 */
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
      // The validator already requires this key; kept as the rule's text.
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

/**
 * CAN-10044 rule A5: installs each plugin the share pins at its commit, or
 * refuses the install, before anything else is written. Pins come only from
 * main's own pin-reading refetch, bound to the reviewed share by its content
 * hash and its plugin list; never from the renderer's document. Unpinned
 * plugins are left to the run, as before; curated shares carry no pins.
 */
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

/** CAN-10131: why a fresh copy was saved but left off. */
export type InstallLeftOff = NonNullable<
  Extract<InstallSharedAutomationResponse, { ok: true }>['leftOff']
>;

/** CAN-10131 rule R2: a closed allow-list for the names the dialog shows. */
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

/**
 * CAN-10131 rule R1, in one place: when turning a fresh copy on was refused,
 * whether the install keeps it saved and off instead of rolling back. Only
 * the generic missing-dependency refusal qualifies, and only for a workflow
 * share (its YAML read by `workflowShareDefaults`, the one reader: inline,
 * or a packaged one's `packagedYaml`, which must hash to the document's pin)
 * with a required GitHub plugin default this computer's catalog has no copy
 * of. Every other refusal, a catalog that can't be read, and every other
 * share answer null: the install rolls back as before. Nothing here turns
 * anything on or installs anything.
 */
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

/**
 * CAN-10131 rule R1: the text of the local pipeline Stage A saved for a
 * packaged workflow's `action` key, for `enableRefusalLeftOff` to read its
 * defaults. Unchecked here: the reader keeps it only when it hashes to the
 * reviewed document's pin. Undefined when there is none or it can't be read.
 */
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
  // Main records the bundled workflow it saved; one the caller names is
  // ignored.
  const bindings: InstallSharedAutomationBindings = { ...request.bindings };
  delete bindings.bundledPipelineLocalId;
  await installAutomationPluginPins(request);
  const bundledId = await saveBundledPipeline(
    request,
    existing,
    installer,
    progress,
  );
  if (bundledId !== undefined) bindings.bundledPipelineLocalId = bundledId;
  // `installedFrom.remoteId` holds a public-share id or a curated catalog
  // key outside a team share, each its own namespace, so `sourceKind` lets
  // each surface recognize its own install.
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
    // The service checks a create's origin itself; an update's is checked
    // here, as `automations:update` checks it.
    const installedFromError = validateAutomationInstalledFrom(
      built.request.installedFrom,
    );
    if (installedFromError)
      throw new SharedAutomationInstallError(installedFromError);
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
  // A fresh copy goes on only once everything it needs is in place, so a
  // schedule never fires against a half-installed automation.
  if (!existing && localAutomationId && request.leaveDisabled !== true) {
    const enabled = await updateAutomationFromForm(
      { id: localAutomationId, enabled: true },
      service,
      installer,
    );
    if (!enabled.ok) {
      const refusal = enabled.error.trim();
      // CAN-10131 rule R1: a required plugin missing here keeps the copy,
      // saved and off, instead of undoing the install.
      leftOff = await enableRefusalLeftOff(
        request.share,
        refusal,
        productionMissingHere,
        packagedActionYaml(request.bindings),
      );
      if (leftOff === null)
        throw new SharedAutomationInstallError(refusal, true);
    }
  }
  const automationId = localAutomationId ?? existing?.id;
  if (automationId === undefined)
    throw new SharedAutomationInstallError('Installation failed.');
  return {
    ok: true,
    automationId,
    outcome: existing ? 'updated' : 'installed',
    ...(leftOff !== null ? { leftOff } : {}),
  };
}

type RollbackFailure = { part: 'workflow' | 'schedule'; message: string };

/**
 * Puts the automation's package pin back first: swaps the row this install
 * replaced back in while the ledger still holds the row it sent. Answers
 * null once the ledger is confirmed to hold the previous row again (also
 * when the write never landed), else why not. A refused swap (`restored:
 * false`) is not confirmed: the ledger holds a row someone else wrote.
 */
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
    // Not the row this install sent: fine only if the write never landed
    // and the ledger still holds the previous row (checked under the lock).
    if (await restorePackageInstallInDaemon(owner, previous, previous))
      return null;
    return 'the automation was given another package install since this update wrote it.';
  } catch (error) {
    return errorText(error, 'Unknown rollback error.');
  }
}

const sharedUpdates = new KeyedAsyncLock();

/** Retry waits for saving a held schedule off; the last one repeats. */
const HELD_OFF_RETRY_MS = [1_000, 5_000, 15_000, 60_000] as const;

/**
 * Holds the failed revision (and any sibling schedules on its workflows)
 * until it is saved off, removed or superseded by a revision with a matching
 * install. Only the failed revision and its enabled siblings may be disabled.
 */
async function turnHeldScheduleOff(
  saved: ScheduledActivity,
  pipelineIds: ReadonlySet<string>,
  release: () => void,
  service: AutomationsService,
  installer: SharedAutomationInstaller,
): Promise<RollbackFailure> {
  const { id } = saved;
  // The revision this rollback saved off. A retry after a sibling's save
  // failed sees it, not an edit by someone else, and goes on to the siblings.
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
      // Never disable another revision. Retain the hold until its pin agrees
      // with the replacement schedule, including removal of the package.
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
      // Record the hold durably first: a restart before the save off lands
      // still refuses this revision's runs. A failed write does not hold the
      // save off back; the final record below must still land.
      await noteScheduleDisabledByFailedRollback(current, pipelineIds, {
        pending: true,
      }).catch((error: unknown) => {
        logMainProcessWarn(
          '[automations] Could not record a failed update hold before turning the schedule off',
          error,
        );
      });
      // This disable retains the update. A fresh, revision-guarded edit
      // preserves its provenance instead of restoring the pre-install log.
      const disable = newScheduleInstall(installer.provenance);
      trackInstallSchedule(disable, current, false);
      const off = await runInScheduleInstall(disable, () =>
        updateAutomationFromForm({ id, enabled: false }, service, installer),
      );
      if (!off.ok) return { ok: false, error: off.error };
      disabledSnapshot = off.activity ?? { ...current, enabled: false };
      ownDisabled = disabledSnapshot;
    }
    // Record the saved-off revision durably before the siblings, so a restart
    // or a sibling that cannot be saved off yet still refuses manual runs.
    await noteScheduleDisabledByFailedRollback(disabledSnapshot, pipelineIds);
    // Also disable enabled sibling schedules sharing the same workflow so
    // releasing the in-memory hold cannot let a sibling run the unconfirmed pin.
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
    release();
    return {
      part: 'schedule',
      message: first.superseded
        ? SCHEDULE_CHANGED_DURING_INSTALL
        : 'The schedule was turned off: its package install could not be put back.',
    };
  }
  // The save goes through the background service; until it lands, the hold
  // keeps the schedule from running here.
  outsideScheduleInstall(() => {
    const retry = (attempt: number): void => {
      const wait =
        HELD_OFF_RETRY_MS[Math.min(attempt, HELD_OFF_RETRY_MS.length - 1)];
      const timer = setTimeout(() => {
        void sharedUpdates
          .run(id, saveOff)
          .catch(() => ({ ok: false as const }))
          .then((saved) => {
            if (saved.ok) release();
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

/**
 * Puts back what a failed install wrote, history included, and leaves
 * anything saved by someone else since as it is. Answers what could not be
 * put back.
 *
 * The package pin goes back first, with the schedules held off meanwhile.
 * When it can't be confirmed, nothing else is undone: the workflow and the
 * schedule stay as the install wrote them, so the schedule never points at
 * reverted or deleted workflow content, and the schedule is turned off
 * (fail closed). The hold does not depend on the background service: it is
 * kept here, honored before any run, until the schedule is saved off.
 */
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
  const holds = Array.from(revisions.values(), (schedule) => ({
    schedule,
    release: holdScheduleFailClosed(schedule.id, pipelineIds),
  }));
  let keepHolds = false;
  try {
    const pin = await putPackagePinBack(progress);
    if (pin === null)
      return await undoInstallWrites(
        request,
        existing,
        installer,
        service,
        transaction,
        progress,
      );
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
    if (!keepHolds) for (const { release } of holds) release();
  }
}

/** Undoes the workflow and schedule writes, once the pin is back. */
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
  // A workflow saved by someone else since the install wrote it is theirs.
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
      // A schedule renamed in passing with the workflow it runs.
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
          // An approved gate replaced the local one, or a dropped shared gate
          // cleared it, so restore it; an empty string clears a gate the copy
          // never had.
          ...(existing.ifCommand !== undefined ||
          request.bindings.approvedRunCondition !== undefined
            ? { ifCommand: existing.ifCommand ?? '' }
            : {}),
          // The update replaced the declaration, so restore it too.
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
        // Main lands a binding-changing shared update off, this restore
        // included; it goes back on through the ordinary validated path.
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
  return failures;
}

/**
 * CAN-8147: installs a shared automation, or applies its update to an
 * installed copy, as one step owned by main. History records one event for
 * each workflow or schedule it creates or changes, by `installer`. A failure
 * puts back the bundled workflow, the schedule and their history as they
 * were, without the install's writes or their undo in that history, except
 * where someone else has saved since: their save and its history stay.
 */
export async function installSharedAutomation(
  request: InstallSharedAutomationRequest,
  installer: SharedAutomationInstaller,
  service: AutomationsService = getAutomationsService(),
): Promise<InstallSharedAutomationResponse> {
  // Read the installed copy only after the previous update has finished
  // its download, pin change and any rollback for this automation.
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
    if (existing) trackInstallSchedule(transaction, existing, false);
    const progress: InstallProgress = {};
    try {
      return await runInstall(request, existing, installer, service, progress);
    } catch (error) {
      // The schedule may have saved: rolling back would leave it naming a
      // removed workflow. The caller reloads before editing again.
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
