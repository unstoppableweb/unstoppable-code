import type {
  AutomationMutationResponse,
  InstallSharedAutomationRequest,
  InstallSharedAutomationResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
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
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import {
  getStoredPipelineIndexEntry,
  readStoredPipelinePresence,
} from '@canopy/execution-engine/pipelines/store-read';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import type {
  WorkflowProvenanceAuthor,
  WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { assertCanopyCloudCapability } from '../canopy-cloud/client';
import { deleteUserPipeline } from '../canopy-runtime/pipeline-definition-dispatch';
import { saveEditorPipeline } from '../pipelines/pipeline-handlers';
import { readPipelineLocalMetadata } from '../pipelines/pipeline-local-metadata-store';
import {
  installAutomationCapabilityPackage,
  removeAutomationCapabilityPackageInstall,
} from '../pipelines/pipeline-package-service';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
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
  runInScheduleInstall,
  SCHEDULE_CHANGED_DURING_INSTALL,
  trackInstallSchedule,
  type ScheduleInstallTransaction,
} from './schedule-provenance';
import { getAutomationsService, type AutomationsService } from './service';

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
  const previousLog =
    previous && recordedId !== undefined
      ? readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: recordedId,
        }).workflowProvenance
      : undefined;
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

async function installCapabilities(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
  saved: ScheduledActivity | undefined,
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
    await installAutomationCapabilityPackage({
      remoteId: request.share.id,
      localAutomationId,
      packageRef: capabilityPackage,
      localContentHash,
      ...(request.source !== 'shared' ? { source: request.source } : {}),
      ...(request.source === 'public' ? { publicShare: true } : {}),
    });
  } else if (existing?.installedFrom?.capabilityPackage !== undefined) {
    if (!localAutomationId)
      throw new SharedAutomationInstallError(
        'The capability package could not be removed. Try again.',
      );
    await removeAutomationCapabilityPackageInstall(localAutomationId);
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
  await installCapabilities(request, existing, response.activity);
  const localAutomationId = response.activity?.id;
  // A fresh copy goes on only once everything it needs is in place, so a
  // schedule never fires against a half-installed automation.
  if (!existing && localAutomationId && request.leaveDisabled !== true) {
    const enabled = await updateAutomationFromForm(
      { id: localAutomationId, enabled: true },
      service,
      installer,
    );
    if (!enabled.ok)
      throw new SharedAutomationInstallError(enabled.error.trim(), true);
  }
  const automationId = localAutomationId ?? existing?.id;
  if (automationId === undefined)
    throw new SharedAutomationInstallError('Installation failed.');
  return {
    ok: true,
    automationId,
    outcome: existing ? 'updated' : 'installed',
  };
}

/**
 * Puts back what a failed install wrote, history included, and leaves
 * anything saved by someone else since as it is. Answers what could not be
 * put back.
 */
async function rollBack(
  request: InstallSharedAutomationRequest,
  existing: ScheduledActivity | undefined,
  installer: SharedAutomationInstaller,
  service: AutomationsService,
  transaction: ScheduleInstallTransaction,
  progress: InstallProgress,
): Promise<Array<{ part: 'workflow' | 'schedule'; message: string }>> {
  transaction.rollingBack = true;
  const failures: Array<{ part: 'workflow' | 'schedule'; message: string }> =
    [];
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
