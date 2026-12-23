import {
  PERSON_WORKFLOW_ACTOR,
  type WorkflowProvenanceAuthor,
} from '@canopy/protocol/pipelines';
import {
  remoteBridgeCommitGuard,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { app } from 'electron';
import { createHash } from 'node:crypto';
import { automationRunHoldsActivity } from '@canopy/desktop-shared/lib/automation-run-phase';
import { automationShareContentKey } from '@canopy/desktop-shared/lib/automation-sharing';
import { publishAutoDeleteActivity } from '../lib/work-entry-auto-delete/activity';
import { collectScheduledAutomationTargetKeys } from '../lib/auto-archive';
import type { ShareOperationResult } from '@canopy/protocol/sharing';
import { readCoworkFolderMissing } from '@canopy/protocol/canopy-core';
import {
  ShareOperationError,
  toShareOperationResult,
  withShareStage,
} from '../sharing/share-operation-result';
import { assertInstalledResourceShare } from '../lib/resource-install-context';
import { assertResourceShareDestination } from '../lib/resource-share-context';
import {
  assertResourceContextSnapshot,
  resourceContextEnabled,
  resourceContextSnapshot,
} from '../lib/resource-context';
import {
  captureBackgroundExecutionContext,
  scopeAutomationsToSelectedContext,
} from '../services/background-execution-context';
import {
  IPC_CHANNELS,
  DEFAULT_CRON_GENERATION_MODEL,
  DEFAULT_IF_COMMAND_GENERATION_MODEL,
  getExecutionHarnessForModel,
  type AutomationCronGenerateRequest,
  type AutomationCronGenerateResponse,
  type AutomationIfCommandGenerateRequest,
  type AutomationIfCommandGenerateResponse,
  type AutomationCreateRequest,
  type AutomationCancelRunRequest,
  type AutomationDeleteRequest,
  type AutomationMutationResponse,
  type AutomationRemoteMetadata,
  type AutomationRunNowRequest,
  type AutomationScheduleMoveRequest,
  type AutomationScheduleMoveResponse,
  type AutomationRunHistoryRequest,
  type AutomationRunHistoryResponse,
  type AutomationRunStatus,
  type AutomationRunTrigger,
  type AutomationUpdateRequest,
  type AnalyzeAutomationCapabilityPackageRequest,
  type ApproveAutomationSharedPipelineReviewRequest,
  type AutomationCapabilityPackageRequest,
  type AutomationsListRequest,
  type AutomationsListResponse,
  AUTOMATION_RUN_HISTORY_DEFAULT_PAGE_SIZE,
  AUTOMATION_RUN_HISTORY_MAX_PAGE_SIZE,
  type CommitAutomationCapabilityPackageRequest,
  type CommitAutomationCapabilityPackageResponse,
  type CreateSharedAutomationIpcRequest,
  type DeleteSharedAutomationIpcRequest,
  type InstallAutomationCapabilityPackageRequest,
  type InstallAutomationPipelinesResponse,
  type InstallSharedAutomationRequest,
  type InstallSharedAutomationResponse,
  type PreviewAutomationPipelinesResponse,
  type ScheduledActivity,
  type ListSharedAutomationsIpcRequest,
  type ResolveAutomationSharedPipelinePinRequest,
  type ResolvedAutomationSharedPipelinePin,
  type UpdateSharedAutomationIpcRequest,
  type VerifyAutomationSharedPipelinePinRequest,
} from '@canopy/desktop-shared/types';
import type {
  PipelinePackageAnalysisSummary,
  PipelinePackageReadiness,
} from '@canopy/execution-engine/types/pipeline';
import type { PipelineShareInstallPin } from '@canopy/protocol/pipelines';
import type { CuratedAutomationDetail } from '@canopy/protocol/automation-catalog';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED as daemonCloudAccount } from '@canopy/core-runtime/node/cloud-account/activation';
import { PipelineSharedInstallPinSchema } from '@canopy/protocol/canopy-core';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import type {
  ListCuratedAutomationsRequest,
  ListCuratedAutomationsResult,
} from '@canopy/desktop-shared/types/curated-automations';
import type {
  ListSharedAutomationsResponse,
  SharedAutomationDetail,
  SharedAutomationPublicShareInfo,
} from '@canopy/protocol/automations';
import {
  validateAutomationAction,
  validateAutomationActionForWrite,
  validateAutomationCreateRequest,
  validateAutomationIfCommand,
  validateAutomationInstalledFrom,
  validateAutomationTrigger,
} from '@canopy/desktop-shared/lib/automations';
import {
  createAutomationFromForm,
  updateAutomationFromForm,
} from '../automations/chat-automation-save';
import {
  installSharedAutomation,
  type SharedAutomationInstaller,
} from '../automations/shared-automation-install';
import {
  ownedChatProjector,
  projectOwnedChatAutomation,
  projectOwnedChatAutomations,
  withOwnedChatProjectionPass,
  type OwnedChatProjector,
} from '../automations/owned-chat-projection';
import { installedPackageWorkflowActivity } from '@canopy/desktop-shared/lib/stored-automation-activity';
import { createWebCoreCloudScheduleRemote } from '../automations/cloud-schedule-remote';
import { DESKTOP_CLOUD_SCHEDULE_HOST } from '../automations/cloud-schedule-host';
import {
  CloudModelChoicesSchema,
  PipelineScheduleDestinationSchema,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import {
  ARCHIVE_SCHEDULE_IMPACT_MAX_CHAT_IDS,
  type ArchiveScheduleTarget,
  type ArchiveScheduleImpact,
} from '@canopy/protocol/automations';

/** A move's confirmed models, with the preflight they were chosen for. */
const MoveModelsSchema = z.strictObject({
  definitionHash: z.string().length(64),
  policyFingerprint: z.string().length(64),
  choices: CloudModelChoicesSchema,
});
import { desktopWebCoreBindingOptions, signedInAccountId } from './cloud-chats';
import { getAutomationsService } from '../automations/service';
import { automationManageDaemon } from '../automations/daemon-automation-manage-route';
import {
  automationManageOwnerFailure,
  takeAutomationManageCaller,
  toAutomationCapabilityPackageAnswer,
  toAutomationManageAnswer,
} from '../automations/automation-manage-route-core';
import {
  serveAutomationManage,
  type AutomationManageOwner,
  type AutomationManageOwnerRequest,
} from '../lib/daemon-automation-store-route';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  createSharedAutomation,
  deleteSharedAutomation,
  getSharedAutomation,
  listSharedAutomations,
  publishAutomationPublicShare,
  revokeAutomationPublicShare,
  updateSharedAutomation,
} from '../automations/canopy-server-client';
import { assertCanopyCloudCapability } from '../canopy-cloud/client';
import { generateCronExpression } from '../automations/cron-generator';
import { generateAutomationIfCommand } from '../automations/if-command-generator';
import { readPreferencesFile } from '../lib/preferences-store';
import { isRecord } from '../lib/type-guards';
import { validateId } from '../lib/validation';
import { sendToWindow } from '../lib/window-send';
import { registerIpcHandler } from './register';
import type { WindowAccessors } from './index';
import {
  analyzeAutomationCapabilityPackage,
  cancelPackageAnalysis,
  createPackagedAutomationCapabilityPackage,
  createReboundAutomationCapabilityPackage,
  getAutomationCapabilityPackageReadiness,
  getSharedPipelineAutomationInstallPin,
  installAutomationCapabilityPackage,
  removeAutomationCapabilityPackageInstall,
  verifySharedPipelineAutomationInstallPin,
  type AnalyzeAutomationCapabilityPackageOptions,
} from '../pipelines/pipeline-package-service';
import {
  installAutomationPipelines,
  pipelinesRecordedByAutomations,
  previewAutomationPipelines,
} from '../pipelines/automation-pipeline-install';
import {
  curatedCatalogContext,
  getCuratedAutomation,
  listCuratedAutomations,
} from '../automations/curated-automation-catalog';

const MAX_CRON_DESCRIPTION_CHARS = 1000;
const MAX_IF_COMMAND_DESCRIPTION_CHARS = 1000;
const AUTOMATIONS_CAPABILITY = 'automations-crud-v1';
const AUTOMATION_CATALOG_CAPABILITY = 'automation-catalog-v1';

async function assertSharedAutomationsSupported(): Promise<void> {
  await assertCanopyCloudCapability(AUTOMATIONS_CAPABILITY);
}

/**
 * The stored `worktree_pipeline` action pipeline an analysis packages as the
 * `action` pipeline: only a user or project pipeline travels that way.
 * Derived from the saved activity, never from the request.
 */
function automationActionPipeline(
  activity: ScheduledActivity | undefined,
): AnalyzeAutomationCapabilityPackageOptions['actionPipeline'] {
  if (activity?.action.type !== 'worktree_pipeline') return undefined;
  const { pipelineSource, pipelineId, pipelineName } = activity.action;
  if (pipelineSource !== 'user' && pipelineSource !== 'project')
    return undefined;
  return {
    source: pipelineSource,
    pipelineId,
    ...(pipelineName ? { name: pipelineName } : {}),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateCreateRequest(request: unknown): string | null {
  return validateAutomationCreateRequest(request);
}

/**
 * The person writing through a renderer's automations IPC, for the history
 * (CAN-7409). A call the Remote Control bridge replays is the controller's.
 * The same test as `formSaveCaller`'s, so the two never classify apart.
 */
function automationIpcAuthor(sender: { id: number }): WorkflowProvenanceAuthor {
  return {
    actor: PERSON_WORKFLOW_ACTOR,
    via:
      resolveRemoteBridgeSender(sender) !== null ? 'remote_control' : 'desktop',
  };
}

function validateUpdateRequest(request: unknown): string | null {
  if (!isRecord(request)) return 'Automation update request must be an object.';
  if (typeof request.id !== 'string' || request.id.trim() === '') {
    return 'Automation id is required.';
  }
  try {
    validateId(request.id, 'automation id');
  } catch (error) {
    return errorMessage(error);
  }
  if (request.name !== undefined) {
    if (typeof request.name !== 'string' || request.name.trim() === '') {
      return 'Automation name must be a non-empty string.';
    }
  }
  if (request.enabled !== undefined && typeof request.enabled !== 'boolean') {
    return 'Automation enabled must be a boolean.';
  }
  if (
    request.reviewedRevision !== undefined &&
    typeof request.reviewedRevision !== 'string'
  ) {
    return 'Automation reviewed revision must be a string.';
  }
  if (
    request.reviewedWorkflowText !== undefined &&
    typeof request.reviewedWorkflowText !== 'string'
  ) {
    return 'Automation reviewed workflow text must be a string.';
  }
  if (request.schedule !== undefined) {
    const scheduleError = validateAutomationTrigger(request.schedule);
    if (scheduleError) return scheduleError;
  }
  if (request.action !== undefined) {
    const actionError = validateAutomationActionForWrite(request.action);
    if (actionError) return actionError;
  }
  if (request.ifCommand !== undefined) {
    const ifCommandError = validateAutomationIfCommand(request.ifCommand);
    if (ifCommandError) return ifCommandError;
  }
  const installedFromError = validateAutomationInstalledFrom(
    request.installedFrom,
  );
  if (installedFromError) return installedFromError;
  return null;
}

const INSTALL_SOURCES: ReadonlySet<unknown> = new Set([
  'shared',
  'public',
  'curated',
]);

/** The install request's shape; its share is built and checked in main. */
function validateInstallSharedRequest(request: unknown): string | null {
  if (
    !isRecord(request) ||
    !isRecord(request.share) ||
    typeof request.share.id !== 'string' ||
    !isRecord(request.share.automation) ||
    !isRecord(request.bindings) ||
    typeof request.installedAt !== 'string' ||
    !INSTALL_SOURCES.has(request.source) ||
    (request.leaveDisabled !== undefined &&
      typeof request.leaveDisabled !== 'boolean')
  )
    return 'The shared workflow install request is invalid.';
  if (request.existingAutomationId === undefined) return null;
  return validateIdRequest({ id: request.existingAutomationId });
}

function validateIdRequest(request: unknown): string | null {
  if (
    !isRecord(request) ||
    typeof request.id !== 'string' ||
    request.id.trim() === ''
  ) {
    return 'Automation id is required.';
  }
  try {
    validateId(request.id, 'automation id');
  } catch (error) {
    return errorMessage(error);
  }
  return null;
}

const RUN_STATUSES = new Set<AutomationRunStatus>([
  'running',
  'success',
  'failure',
  'skipped',
  'canceled',
  'missed',
]);
const RUN_TRIGGERS = new Set<AutomationRunTrigger>([
  'scheduled',
  'manual',
  'catch_up',
]);

function validateRunHistoryRequest(
  request: unknown,
): AutomationRunHistoryRequest {
  if (!isRecord(request) || typeof request.activityId !== 'string') {
    throw new Error('Automation activity id is required.');
  }
  validateId(request.activityId, 'automation activity id');
  if (request.cursor !== undefined && typeof request.cursor !== 'string') {
    throw new Error('Automation run history cursor must be a string.');
  }
  if (
    request.limit !== undefined &&
    (!Number.isInteger(request.limit) ||
      (request.limit as number) < 1 ||
      (request.limit as number) > AUTOMATION_RUN_HISTORY_MAX_PAGE_SIZE)
  ) {
    throw new Error(
      `Automation run history limit must be between 1 and ${AUTOMATION_RUN_HISTORY_MAX_PAGE_SIZE}.`,
    );
  }
  if (
    request.statuses !== undefined &&
    (!Array.isArray(request.statuses) ||
      request.statuses.some((status) => !RUN_STATUSES.has(status as never)))
  ) {
    throw new Error('Automation run history statuses are invalid.');
  }
  if (
    request.triggers !== undefined &&
    (!Array.isArray(request.triggers) ||
      request.triggers.some((trigger) => !RUN_TRIGGERS.has(trigger as never)))
  ) {
    throw new Error('Automation run history triggers are invalid.');
  }
  return {
    activityId: request.activityId,
    ...(request.cursor ? { cursor: request.cursor } : {}),
    limit:
      request.limit === undefined
        ? AUTOMATION_RUN_HISTORY_DEFAULT_PAGE_SIZE
        : (request.limit as number),
    ...(request.statuses
      ? { statuses: request.statuses as AutomationRunStatus[] }
      : {}),
    ...(request.triggers
      ? { triggers: request.triggers as AutomationRunTrigger[] }
      : {}),
  };
}

function validateGenerateCronRequest(request: unknown): string | null {
  if (
    !isRecord(request) ||
    typeof request.description !== 'string' ||
    request.description.trim() === ''
  ) {
    return 'Trigger schedule description is required.';
  }
  if (request.description.length > MAX_CRON_DESCRIPTION_CHARS) {
    return `Trigger schedule description is too long (max ${MAX_CRON_DESCRIPTION_CHARS} characters).`;
  }
  return null;
}

function validateGenerateIfCommandRequest(request: unknown): string | null {
  if (
    !isRecord(request) ||
    typeof request.description !== 'string' ||
    request.description.trim() === ''
  ) {
    return 'If Command description is required.';
  }
  if (request.description.length > MAX_IF_COMMAND_DESCRIPTION_CHARS) {
    return `If Command description is too long (max ${MAX_IF_COMMAND_DESCRIPTION_CHARS} characters).`;
  }
  const currentCommandError = validateAutomationIfCommand(
    request.currentCommand,
  );
  if (currentCommandError) return currentCommandError;
  return null;
}

/** The window accessors the automations service drives. */
type AutomationsWindowAccessors = Pick<
  WindowAccessors,
  | 'getMainWindow'
  | 'getAppAdvisorWindow'
  | 'openAppAdvisorWindow'
  | 'ensureAppAdvisorWindow'
  | 'sendAppAdvisorWindowCommand'
>;

/*
 * The window's automation listing and sharing calls as owners, so App
 * Advisor's automation sharing in Electron main makes the same ones
 * (CAN-6003).
 */

/**
 * The hash of what the automation's shared copy is built from, read as soon
 * as a share request arrives so an edit made meanwhile still reads as
 * unpublished (CAN-8242). It hashes the automation as the window lists it (an owned
 * chat's projection), the same one the share panel hashes.
 *
 * The hash only feeds that label, so a failed read keeps no hash and the
 * share still goes out; the label then stays unknown (CAN-8252).
 */
async function automationLocalContentHash(
  activityId: string,
): Promise<string | undefined> {
  try {
    const activities = await getAutomationsService().allActivities();
    const activity = activities.find((entry) => entry.id === activityId);
    if (activity === undefined) return undefined;
    const listed = withOwnedChatProjectionPass(() =>
      projectOwnedChatAutomation(activity, activities),
    );
    return createHash('sha256')
      .update(automationShareContentKey(listed))
      .digest('hex');
  } catch (error: unknown) {
    logMainProcessError(
      'Could not hash the automation for its share; sharing without it',
      error,
    );
    return undefined;
  }
}

async function writeRemoteMetadataFromDetail(
  activityId: string,
  detail: SharedAutomationDetail,
  localContentHash: string | undefined,
  expectedRemote?: Readonly<AutomationRemoteMetadata>,
): Promise<void> {
  await getAutomationsService().setActivityRemoteMetadata(
    activityId,
    {
      accountId: detail.createdBy.id,
      remoteId: detail.id,
      contentHash: detail.contentHash,
      ...(localContentHash === undefined ? {} : { localContentHash }),
      shareScope: detail.shareScope,
      // Server-canonical share/update time — the local clock can drift from
      // the timestamps the server reports in list/detail responses.
      sharedAt: detail.updatedAt,
    },
    expectedRemote,
  );
}

export async function listAutomationsForCaller(
  request?: AutomationsListRequest,
): Promise<AutomationsListResponse> {
  const includeTargets =
    isRecord(request) && request.includeWorkflowTargets === true;
  const context =
    includeTargets && resourceContextEnabled()
      ? await resourceContextSnapshot()
      : undefined;
  const service = getAutomationsService();
  const snapshot = projectOwnedChatAutomations(
    await service.list(),
    await service.allActivities(),
  );
  // App Advisor lists what the Automations page shows; everything else
  // reads the full snapshot.
  const scoped =
    isRecord(request) && request.scope === 'selected-context'
      ? await scopeAutomationsToSelectedContext(snapshot)
      : snapshot;
  if (!includeTargets) return scoped;
  const projected = await service.withWorkflowTargets(
    scoped,
    await captureBackgroundExecutionContext(),
  );
  if (context !== undefined) await assertResourceContextSnapshot(context);
  return projected;
}

export async function listSharedAutomationsForCaller(
  request: ListSharedAutomationsIpcRequest,
): Promise<ListSharedAutomationsResponse> {
  await assertSharedAutomationsSupported();
  return listSharedAutomations(request);
}

export async function getSharedAutomationForCaller(
  automationId: string,
): Promise<SharedAutomationDetail> {
  validateId(automationId, 'shared automation id');
  await assertSharedAutomationsSupported();
  return getSharedAutomation(automationId);
}

export async function createSharedAutomationForCaller(
  request: CreateSharedAutomationIpcRequest,
): Promise<ShareOperationResult<SharedAutomationDetail>> {
  const { activityId, ...createRequest } = request;
  validateId(activityId, 'automation id');
  return toShareOperationResult(async () => {
    // Read first, nearest the snapshot the caller built the document from.
    const localContentHash = await automationLocalContentHash(activityId);
    await withShareStage('access', async () => {
      await assertSharedAutomationsSupported();
      if (resourceContextEnabled()) {
        await getAutomationsService().assertActivityResourceContext(activityId);
        const destination = await assertResourceShareDestination(createRequest);
        await assertInstalledResourceShare(
          'automations',
          activityId,
          destination,
          getSharedAutomation,
        );
      }
    });
    const detail = await createSharedAutomation(createRequest);
    await writeRemoteMetadataFromDetail(activityId, detail, localContentHash);
    return detail;
  });
}

export async function updateSharedAutomationForCaller(
  request: UpdateSharedAutomationIpcRequest,
): Promise<ShareOperationResult<SharedAutomationDetail>> {
  const { activityId, ...updateRequest } = request;
  validateId(activityId, 'automation id');
  validateId(updateRequest.automationId, 'shared automation id');
  return toShareOperationResult(async () => {
    if (updateRequest.keepsPublishedContent === true) {
      const expectedRemote = await withShareStage('access', async () => {
        await assertSharedAutomationsSupported();
        const remote =
          await getAutomationsService().getActivityRemoteMetadata(activityId);
        if (remote?.remoteId !== updateRequest.automationId) {
          throw new ShareOperationError(
            'unavailable',
            'The local workflow is no longer linked to this share.',
          );
        }
        return remote;
      });
      const detail = await updateSharedAutomation(updateRequest);
      await writeRemoteMetadataFromDetail(
        activityId,
        detail,
        undefined,
        expectedRemote,
      );
      return detail;
    }
    const localContentHash = await automationLocalContentHash(activityId);
    await withShareStage('access', assertSharedAutomationsSupported);
    const detail = await updateSharedAutomation(updateRequest);
    await writeRemoteMetadataFromDetail(activityId, detail, localContentHash);
    return detail;
  });
}

export async function deleteSharedAutomationForCaller(
  request: DeleteSharedAutomationIpcRequest,
): Promise<void> {
  validateId(request.automationId, 'shared automation id');
  await assertSharedAutomationsSupported();
  await deleteSharedAutomation(request);
  await getAutomationsService().clearActivityRemoteMetadataByRemoteId(
    request.automationId,
  );
}

export async function resolveSharedPipelinePinForCaller(
  request: ResolveAutomationSharedPipelinePinRequest,
): Promise<ResolvedAutomationSharedPipelinePin> {
  return getSharedPipelineAutomationInstallPin(request.remoteId);
}

/** The windows' list; a failed projection is logged and not sent. */
function projectPublishedAutomations(
  stored: AutomationsListResponse,
  activities: readonly ScheduledActivity[],
  project: OwnedChatProjector,
): AutomationsListResponse | undefined {
  try {
    return projectOwnedChatAutomations(stored, activities, project);
  } catch (error) {
    logMainProcessError('Failed to publish the automations list', error);
    return undefined;
  }
}

/**
 * The one caller value of a form save, from one reading of its sender: the
 * history's author (CAN-7409) and, CAN-8019 (A11), whether it is the
 * person's own automation editor, which may manage a standing republish
 * grant. A Remote Control controller's call reaches these handlers through
 * the hidden bridge renderer and is not that editor, so it never does. Invariant: the bridge is
 * the only renderer that relays someone other than this computer's person; a
 * new one must be excluded here too.
 */
function formSaveCaller(sender: { id: number }): SharedAutomationInstaller {
  const provenance = automationIpcAuthor(sender);
  return provenance.via === 'desktop'
    ? { provenance, personEditor: true, artifactBinder: true }
    : { provenance };
}

/** A ticket the owner can't take: the window's call already ended. */
const AUTOMATION_MANAGE_EXPIRED = 'This request expired. Try again.';

function isAutomationCreateRequest(
  request: unknown,
): request is AutomationCreateRequest {
  return validateCreateRequest(request) === null;
}

function isInstallSharedRequest(
  request: unknown,
): request is InstallSharedAutomationRequest {
  return validateInstallSharedRequest(request) === null;
}

const CAPABILITY_PACKAGE_SOURCES: ReadonlySet<unknown> = new Set([
  undefined,
  'shared',
  'public',
  'curated',
]);

/**
 * CAN-9910 (W622): a capability package install stage as the daemon carried
 * it: Stage A (or its preview) names the package, Stage B also names its
 * automation, and a removal only the automation.
 */
function isCapabilityPackageInstallRequest(
  request: unknown,
): request is InstallAutomationCapabilityPackageRequest {
  if (!isRecord(request)) return false;
  if (request.remove === true)
    return (
      typeof request.localAutomationId === 'string' &&
      request.stage === undefined
    );
  const names =
    typeof request.remoteId === 'string' &&
    isRecord(request.packageRef) &&
    CAPABILITY_PACKAGE_SOURCES.has(request.source) &&
    (request.publicShare === undefined ||
      typeof request.publicShare === 'boolean');
  if (request.stage === 'pipelines' || request.stage === 'pipelines-preview')
    return (
      names &&
      (request.existingPipelines === undefined ||
        Array.isArray(request.existingPipelines))
    );
  return (
    names &&
    request.stage === undefined &&
    (request.remove === undefined || request.remove === false) &&
    typeof request.localAutomationId === 'string' &&
    (request.localContentHash === undefined ||
      typeof request.localContentHash === 'string')
  );
}

/**
 * A capability package install stage's work in main (CAN-9910 W622): what
 * the IPC handler did before the daemon admitted it. The account check for
 * a curated package runs in the handler, before the request is sent.
 */
async function installCapabilityPackageStage(
  service: ReturnType<typeof getAutomationsService>,
  request: InstallAutomationCapabilityPackageRequest,
): Promise<
  | InstallAutomationPipelinesResponse
  | PreviewAutomationPipelinesResponse
  | undefined
> {
  // Stage A: materialize the package's pipelines before the automation
  // exists; its preview is the update review's dry run. Stage B (below)
  // records the automation-owner install.
  if (request.stage === 'pipelines' || request.stage === 'pipelines-preview') {
    // Each installed copy keeps its own pipelines.
    const options = {
      recordedPipelineIds: pipelinesRecordedByAutomations(
        (await service.list()).activities,
      ),
    };
    return request.stage === 'pipelines'
      ? installAutomationPipelines(request, options)
      : previewAutomationPipelines(request, options);
  }
  validateId(request.localAutomationId, 'automation id');
  if (request.remove === true) {
    await removeAutomationCapabilityPackageInstall(request.localAutomationId);
    return undefined;
  }
  await installAutomationCapabilityPackage(request);
  return undefined;
}

/** The pin a review approval names, or the action check's own refusal. */
function approvalPinError(installPin: unknown): string | null {
  return validateAutomationAction({
    type: 'worktree_pipeline',
    workspaceId: 'review',
    pipelineId: 'review',
    pipelineSource: 'shared',
    sharedPipeline: {
      serverId: 'canopy-cloud',
      remoteId: 'review',
      installPin,
    },
  });
}

/** Every pin the action check accepts, but strict; a missing pin refuses. */
const INVALID_APPROVAL_PIN =
  'Worktree pipeline action sharedPipeline.installPin must be a valid pipeline install pin.';

/**
 * CAN-9910 (W611): main's side of `core.automation.manage.*`. core-daemon
 * admitted the request against its automation store at `revision`, and
 * answered an unknown schedule itself; main reloads a cache read at another
 * revision, then applies the person's policy exactly as the windows' IPC
 * did. Failures answer the page as they always have, never by throwing.
 */
function automationManageOwner(
  service: ReturnType<typeof getAutomationsService>,
): AutomationManageOwner {
  const answer = async (
    request: AutomationManageOwnerRequest['request'],
  ): Promise<unknown> => {
    switch (request.op) {
      case 'list':
        // CAN-7409: only the windows' list names who added each schedule.
        return service.withAddedBy(
          await listAutomationsForCaller({
            ...(request.scope && { scope: request.scope }),
            ...(request.includeWorkflowTargets !== undefined && {
              includeWorkflowTargets: request.includeWorkflowTargets,
            }),
          }),
        );
      case 'create': {
        const caller = takeAutomationManageCaller(
          'create',
          request.callerTicket,
        );
        if (!caller) return { ok: false, error: AUTOMATION_MANAGE_EXPIRED };
        const form = request.request;
        if (!isAutomationCreateRequest(form))
          return {
            ok: false,
            error:
              validateCreateRequest(form) ??
              'Automation request must be an object.',
          };
        try {
          return await createAutomationFromForm(form, service, caller);
        } catch (error) {
          const coworkFolderMissing = readCoworkFolderMissing(error);
          return {
            ok: false,
            error: errorMessage(error),
            ...(coworkFolderMissing ? { coworkFolderMissing } : {}),
          };
        }
      }
      case 'delete': {
        const caller = takeAutomationManageCaller(
          'delete',
          request.callerTicket,
        );
        if (!caller) return { ok: false, error: AUTOMATION_MANAGE_EXPIRED };
        try {
          return await service.delete(
            {
              id: request.id,
              ...(request.pendingUsageLimitResumeOnly !== undefined && {
                pendingUsageLimitResumeOnly:
                  request.pendingUsageLimitResumeOnly,
              }),
              ...(request.keepPipeline !== undefined && {
                keepPipeline: request.keepPipeline,
              }),
              ...(request.workflow !== undefined && {
                workflow: request.workflow,
              }),
            },
            undefined,
            undefined,
            caller.provenance,
          );
        } catch (error) {
          return { ok: false, error: errorMessage(error) };
        }
      }
      case 'runNow':
        try {
          return await service.runNow({ id: request.id });
        } catch (error) {
          return { ok: false, error: errorMessage(error) };
        }
      case 'moveSchedule': {
        const destination =
          request.destination === undefined
            ? undefined
            : PipelineScheduleDestinationSchema.safeParse(request.destination);
        if (destination !== undefined && !destination.success)
          return { ok: false, error: 'Choose a cloud project or task.' };
        const models =
          request.models === undefined
            ? undefined
            : MoveModelsSchema.safeParse(request.models);
        if (models !== undefined && !models.success)
          return { ok: false, error: 'Choose a cloud model for each step.' };
        try {
          return await service.moveSchedule({
            id: request.id,
            to: request.to,
            ...(destination === undefined
              ? {}
              : { destination: destination.data }),
            ...(models === undefined ? {} : { models: models.data }),
          });
        } catch (error) {
          return { ok: false, error: errorMessage(error) };
        }
      }
      // CAN-9910 (W622): the install dialog's one step (CAN-8147).
      case 'installShared': {
        const caller = takeAutomationManageCaller(
          'installShared',
          request.callerTicket,
        );
        if (!caller) return { ok: false, error: AUTOMATION_MANAGE_EXPIRED };
        const form = request.request;
        if (
          !isInstallSharedRequest(form) ||
          form.existingAutomationId !== request.existingAutomationId
        )
          return {
            ok: false,
            error:
              validateInstallSharedRequest(form) ??
              'The shared workflow install request is invalid.',
          };
        try {
          return await installSharedAutomation(form, caller, service);
        } catch (error) {
          return { ok: false, error: errorMessage(error) };
        }
      }
      // A failed stage throws its message to the window, as the IPC did.
      case 'installCapabilityPackage': {
        if (!isCapabilityPackageInstallRequest(request.request))
          throw new Error('The capability package install request is invalid.');
        return toAutomationCapabilityPackageAnswer(
          await installCapabilityPackageStage(service, request.request),
        );
      }
      case 'approveSharedPipelineReview': {
        const caller = takeAutomationManageCaller(
          'approveSharedPipelineReview',
          request.callerTicket,
        );
        if (!caller) return { ok: false, error: AUTOMATION_MANAGE_EXPIRED };
        const pinError = approvalPinError(request.installPin);
        if (pinError) return { ok: false, error: pinError };
        return service.approveSharedPipelineReview(
          {
            id: request.id,
            installPin: request.installPin,
            ...(request.runNow !== undefined && { runNow: request.runNow }),
          },
          caller.provenance,
        );
      }
    }
  };
  return async ({ revision, request }) => {
    try {
      await service.syncStoreRevision(revision);
      return toAutomationManageAnswer(await answer(request));
    } catch (error) {
      // The list (and any step that throws) answers its own message.
      return automationManageOwnerFailure(error);
    }
  };
}

export function registerAutomationsHandlers(
  accessors: AutomationsWindowAccessors,
): void {
  const service = getAutomationsService();
  // CAN-6183: cloud schedules are stored through main's web core connection.
  service.setCloudScheduleRemote(
    createWebCoreCloudScheduleRemote(
      // Not behind the cloud chats flag (CAN-6917): the web core serves
      // schedules behind its own rollout flag, as it does cloud runs.
      { ...desktopWebCoreBindingOptions(), isEnabled: () => true },
      app.getVersion(),
      signedInAccountId,
    ),
  );
  service.setCloudScheduleHost(DESKTOP_CLOUD_SCHEDULE_HOST);
  service.configure({
    getMainWindow: accessors.getMainWindow,
    getAppAdvisorWindow: accessors.getAppAdvisorWindow,
    openAppAdvisorWindow: accessors.openAppAdvisorWindow,
    ensureAppAdvisorWindow: accessors.ensureAppAdvisorWindow,
    sendAppAdvisorWindowCommand: accessors.sendAppAdvisorWindowCommand,
    onChange: (stored: AutomationsListResponse) => {
      const activities = service.loadedActivities();
      // CAN-7087: one synchronous pass projects the target keys and the list,
      // reading each owned pipeline once. The projector caches what it read,
      // so it must not outlive the pass.
      const project = ownedChatProjector();
      const { keys, snapshot } = withOwnedChatProjectionPass(() => ({
        keys: collectScheduledAutomationTargetKeys(
          stored.activities,
          new Set(
            stored.recentRuns
              .filter(automationRunHoldsActivity)
              .map((run) => run.activityId),
          ),
          project,
        ),
        // Windows edit a converted automation as its chat action (CAN-4551),
        // with its workflow-page facts counted across every context (CAN-5782).
        snapshot:
          activities === undefined
            ? undefined
            : projectPublishedAutomations(stored, activities, project),
      }));
      publishAutoDeleteActivity('automations', keys);
      if (activities === undefined) {
        // The file isn't read yet; republishing reads it and lands here again.
        void service.republish().catch((error: unknown) => {
          logMainProcessError('Failed to publish the automations list', error);
        });
        return;
      }
      if (snapshot === undefined) return;
      const published = service.withAddedBy(snapshot);
      sendToWindow(
        accessors.getMainWindow(),
        IPC_CHANNELS.automationsChanged,
        published,
      );
      sendToWindow(
        accessors.getAppAdvisorWindow(),
        IPC_CHANNELS.automationsChanged,
        published,
      );
    },
  });

  // CAN-9910 (W611): the page's list and writes below go to core-daemon,
  // which reaches this service back as the automation store's owner host.
  serveAutomationManage(automationManageOwner(service));

  registerIpcHandler<
    [AutomationsListRequest | undefined],
    AutomationsListResponse
  >(IPC_CHANNELS.automationsList, async (_event, request) =>
    automationManageDaemon.list({
      ...(isRecord(request) &&
        request.scope === 'selected-context' && { scope: 'selected-context' }),
      ...(isRecord(request) &&
        request.includeWorkflowTargets === true && {
          includeWorkflowTargets: true,
        }),
    }),
  );

  registerIpcHandler<[ArchiveScheduleTarget], ArchiveScheduleImpact[]>(
    IPC_CHANNELS.automationsListArchiveImpact,
    async (event, request) => {
      const target = z
        .strictObject({
          projectId: z.string().min(1),
          worktreeId: z.string().min(1),
          chatIds: z
            .array(z.string().min(1))
            .max(ARCHIVE_SCHEDULE_IMPACT_MAX_CHAT_IDS)
            .optional(),
        })
        .parse(request);
      validateId(target.projectId, 'project id');
      validateId(target.worktreeId, 'task id');
      for (const chatId of target.chatIds ?? []) validateId(chatId, 'chat id');
      const stillAuthorized = remoteBridgeCommitGuard(event.sender);
      const schedules = await service.listArchiveImpact(target);
      if (stillAuthorized?.() === false)
        throw new Error('Remote Control authorization ended.');
      return schedules;
    },
  );

  registerIpcHandler<
    [AutomationRunHistoryRequest],
    AutomationRunHistoryResponse
  >(IPC_CHANNELS.automationsListRuns, async (_event, request) => {
    const safeRequest = validateRunHistoryRequest(request);
    const response = await service.listRuns(safeRequest);
    return JSON.parse(JSON.stringify(response)) as AutomationRunHistoryResponse;
  });

  registerIpcHandler<[AutomationCreateRequest], AutomationMutationResponse>(
    IPC_CHANNELS.automationsCreate,
    async (event, request) => {
      try {
        const validationError = validateCreateRequest(request);
        if (validationError) return { ok: false, error: validationError };
        // A person writing the automation clears any agent marker, and may
        // save a chat automation as a pipeline (CAN-4551).
        // CAN-8019 (A11): the person's own editor is the one caller that
        // manages `artifactRepublish`. A Remote Control controller's call,
        // replayed by the bridge renderer, is not that person's editor.
        // CAN-9910 (W611): through core-daemon; the caller stays in main.
        return await automationManageDaemon.create(
          request,
          formSaveCaller(event.sender),
        );
      } catch (error) {
        const coworkFolderMissing = readCoworkFolderMissing(error);
        return {
          ok: false,
          error: errorMessage(error),
          ...(coworkFolderMissing ? { coworkFolderMissing } : {}),
        };
      }
    },
  );

  registerIpcHandler<[AutomationUpdateRequest], AutomationMutationResponse>(
    IPC_CHANNELS.automationsUpdate,
    async (event, request) => {
      try {
        const validationError = validateUpdateRequest(request);
        if (validationError) return { ok: false, error: validationError };
        return await updateAutomationFromForm(
          request,
          service,
          formSaveCaller(event.sender),
        );
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
  );

  // CAN-8147: the install dialog's one step. Main saves the bundled
  // workflow, the schedule and its capability package, turns a fresh copy
  // on, and puts everything back, history included, when a step fails.
  // CAN-9910 (W622): through core-daemon, which admits an update only for an
  // installed copy its store holds; the installer stays in main.
  registerIpcHandler<
    [InstallSharedAutomationRequest],
    InstallSharedAutomationResponse
  >(IPC_CHANNELS.automationsInstallShared, async (event, request) => {
    try {
      const validationError = validateInstallSharedRequest(request);
      if (validationError) return { ok: false, error: validationError };
      return await automationManageDaemon.installShared(
        request,
        formSaveCaller(event.sender),
      );
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });

  registerIpcHandler<[AutomationDeleteRequest], AutomationMutationResponse>(
    IPC_CHANNELS.automationsDelete,
    async (event, request) => {
      try {
        const validationError = validateIdRequest(request);
        if (validationError) return { ok: false, error: validationError };
        if (
          request.pendingUsageLimitResumeOnly !== undefined &&
          typeof request.pendingUsageLimitResumeOnly !== 'boolean'
        )
          return {
            ok: false,
            error: 'Invalid pending resume delete condition.',
          };
        if (
          (request.keepPipeline !== undefined &&
            typeof request.keepPipeline !== 'boolean') ||
          (request.workflow !== undefined &&
            typeof request.workflow !== 'boolean')
        )
          return { ok: false, error: 'Invalid delete request.' };
        // CAN-9910 (W611): through core-daemon; the author stays in main.
        return await automationManageDaemon.delete(
          request,
          formSaveCaller(event.sender),
        );
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
  );

  registerIpcHandler<[AutomationRunNowRequest], AutomationMutationResponse>(
    IPC_CHANNELS.automationsRunNow,
    async (_event, request) => {
      try {
        const validationError = validateIdRequest(request);
        if (validationError) return { ok: false, error: validationError };
        return await automationManageDaemon.runNow({ id: request.id });
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
  );

  // The Run in control (CAN-6917): a workflow schedule moves to the cloud or
  // back; a move to the cloud may ask for a destination or models first.
  registerIpcHandler<
    [AutomationScheduleMoveRequest],
    AutomationScheduleMoveResponse
  >(IPC_CHANNELS.automationsMoveSchedule, async (_event, request) => {
    try {
      const validationError = validateIdRequest(request);
      if (validationError) return { ok: false, error: validationError };
      if (request.to !== 'cloud' && request.to !== 'local')
        return { ok: false, error: 'Choose where the schedule runs.' };
      const destination =
        request.destination === undefined
          ? undefined
          : PipelineScheduleDestinationSchema.safeParse(request.destination);
      if (destination !== undefined && !destination.success)
        return { ok: false, error: 'Choose a cloud project or task.' };
      const models =
        request.models === undefined
          ? undefined
          : MoveModelsSchema.safeParse(request.models);
      if (models !== undefined && !models.success)
        return { ok: false, error: 'Choose a cloud model for each step.' };
      return await automationManageDaemon.moveSchedule({
        id: request.id,
        to: request.to,
        ...(destination === undefined ? {} : { destination: destination.data }),
        ...(models === undefined ? {} : { models: models.data }),
      });
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });

  registerIpcHandler<[AutomationCancelRunRequest], AutomationMutationResponse>(
    IPC_CHANNELS.automationsCancelRun,
    async (_event, request) => {
      if (!isRecord(request) || typeof request.runId !== 'string') {
        return { ok: false, error: 'Run id is required.' };
      }
      try {
        validateId(request.runId, 'automation run id');
        return await service.cancelRun({ runId: request.runId });
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
  );

  registerIpcHandler<
    [AutomationCronGenerateRequest],
    AutomationCronGenerateResponse
  >(IPC_CHANNELS.automationsGenerateCron, async (_event, request) => {
    try {
      const validationError = validateGenerateCronRequest(request);
      if (validationError) return { ok: false, error: validationError };
      const preferences = await readPreferencesFile();
      const model =
        preferences.cronGenerationModel ?? DEFAULT_CRON_GENERATION_MODEL;
      const thinkingLevel = preferences.cronGenerationThinkingLevel ?? 'medium';
      if (!getExecutionHarnessForModel(model)) {
        return {
          ok: false,
          error: `No execution harness is available for model "${model}".`,
        };
      }
      // CAN-9910: core-daemon runs the model call (cron-generator.ts).
      const result = await generateCronExpression({
        description: request.description,
        model,
        thinkingLevel,
      });
      return { ok: true, expression: result.expression };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });

  registerIpcHandler<
    [AutomationIfCommandGenerateRequest],
    AutomationIfCommandGenerateResponse
  >(IPC_CHANNELS.automationsGenerateIfCommand, async (_event, request) => {
    try {
      const validationError = validateGenerateIfCommandRequest(request);
      if (validationError) return { ok: false, error: validationError };
      const preferences = await readPreferencesFile();
      const result = await generateAutomationIfCommand({
        description: request.description,
        currentCommand: request.currentCommand,
        model:
          preferences.ifCommandGenerationModel ??
          DEFAULT_IF_COMMAND_GENERATION_MODEL,
        thinkingLevel: preferences.ifCommandGenerationThinkingLevel ?? 'medium',
      });
      return { ok: true, command: result.command };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });

  // Shared-Automation cloud CRUD (CAN-1581). These mirror the shared-Agent
  // handlers: they throw (rejecting the invoke) rather than returning the
  // local mutation envelope, and every one is gated on the server capability.

  registerIpcHandler<
    [ListSharedAutomationsIpcRequest],
    ListSharedAutomationsResponse
  >(IPC_CHANNELS.automationsSharedList, async (_event, request) =>
    listSharedAutomationsForCaller(request),
  );

  registerIpcHandler<[string], SharedAutomationDetail>(
    IPC_CHANNELS.automationsSharedGet,
    async (_event, automationId) => getSharedAutomationForCaller(automationId),
  );

  registerIpcHandler<
    [ListCuratedAutomationsRequest?],
    ListCuratedAutomationsResult
  >(IPC_CHANNELS.automationsCuratedList, async (_event, request = {}) => {
    // CAN-9910: one account for the capability check and the read.
    return listCuratedAutomations(request, await curatedCatalogContext());
  });

  registerIpcHandler<[string], CuratedAutomationDetail>(
    IPC_CHANNELS.automationsCuratedGet,
    async (_event, key) => {
      if (!isCuratedCatalogKey(key)) {
        throw new Error('Invalid curated workflow key.');
      }
      return getCuratedAutomation(key, await curatedCatalogContext());
    },
  );

  registerIpcHandler<
    [CreateSharedAutomationIpcRequest],
    ShareOperationResult<SharedAutomationDetail>
  >(IPC_CHANNELS.automationsSharedCreate, async (_event, request) =>
    createSharedAutomationForCaller(request),
  );

  registerIpcHandler<
    [UpdateSharedAutomationIpcRequest],
    ShareOperationResult<SharedAutomationDetail>
  >(IPC_CHANNELS.automationsSharedUpdate, async (_event, request) =>
    updateSharedAutomationForCaller(request),
  );

  registerIpcHandler<[DeleteSharedAutomationIpcRequest], void>(
    IPC_CHANNELS.automationsSharedDelete,
    async (_event, request) => deleteSharedAutomationForCaller(request),
  );
  registerIpcHandler<[string, string?], SharedAutomationPublicShareInfo>(
    IPC_CHANNELS.automationsPublicSharePublish,
    async (
      _event,
      automationId,
      expectedContentHash,
    ): Promise<SharedAutomationPublicShareInfo> => {
      validateId(automationId, 'shared automation id');
      await assertSharedAutomationsSupported();
      return publishAutomationPublicShare(automationId, expectedContentHash);
    },
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.automationsPublicShareRevoke,
    async (_event, automationId): Promise<void> => {
      validateId(automationId, 'shared automation id');
      await assertSharedAutomationsSupported();
      await revokeAutomationPublicShare(automationId);
    },
  );
  registerIpcHandler<
    [AnalyzeAutomationCapabilityPackageRequest],
    PipelinePackageAnalysisSummary
  >(
    IPC_CHANNELS.automationsCapabilityPackageAnalyze,
    async (_event, request) => {
      if (
        request.activityId === undefined ||
        request.pipelineContent === undefined
      )
        return analyzeAutomationCapabilityPackage(request);
      validateId(request.activityId, 'activityId');
      const actionPipeline = automationActionPipeline(
        (await service.list()).activities.find(
          (activity) => activity.id === request.activityId,
        ),
      );
      return actionPipeline
        ? analyzeAutomationCapabilityPackage(request, { actionPipeline })
        : analyzeAutomationCapabilityPackage(request);
    },
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.automationsCapabilityPackageCancel,
    async (_event, analysisId) => {
      validateId(analysisId, 'package analysis id');
      await cancelPackageAnalysis(analysisId);
    },
  );
  registerIpcHandler<
    [CommitAutomationCapabilityPackageRequest],
    ShareOperationResult<CommitAutomationCapabilityPackageResponse>
  >(IPC_CHANNELS.automationsCapabilityPackageCommit, (_event, request) =>
    toShareOperationResult(async () => {
      if ('localAutomationId' in request) {
        validateId(request.localAutomationId, 'automation id');
        if (resourceContextEnabled())
          await service.assertActivityResourceContext(
            request.localAutomationId,
          );
      }
      if ('reboundWorkflow' in request) {
        // CAN-6455: a packaged install shared as its workflow. The workflow
        // comes from the saved automation, as the renderer lists it.
        const { activities } = await service.list();
        const saved = activities.find(
          (activity) => activity.id === request.localAutomationId,
        );
        const workflow = saved
          ? installedPackageWorkflowActivity(
              projectOwnedChatAutomation(saved, activities),
            )
          : null;
        if (
          workflow?.action.type !== 'worktree_pipeline' ||
          workflow.installedFrom?.capabilityPackage?.digest !==
            request.packageRef.digest
        )
          throw new ShareOperationError(
            'unavailable',
            'This schedule can’t share its installed package as a workflow.',
          );
        return createReboundAutomationCapabilityPackage(
          request,
          workflow.action.pipelineId,
          () => accessors.getMainWindow(),
        );
      }
      return createPackagedAutomationCapabilityPackage(request, () =>
        accessors.getMainWindow(),
      );
    }, 'prepare'),
  );
  registerIpcHandler<
    [AutomationCapabilityPackageRequest],
    PipelinePackageReadiness
  >(
    IPC_CHANNELS.automationsCapabilityPackageReadiness,
    async (_event, request) => {
      if (request.source === 'curated' && !daemonCloudAccount) {
        await assertCanopyCloudCapability(AUTOMATION_CATALOG_CAPABILITY);
      }
      return getAutomationCapabilityPackageReadiness(request);
    },
  );
  registerIpcHandler<
    [InstallAutomationCapabilityPackageRequest],
    | InstallAutomationPipelinesResponse
    | PreviewAutomationPipelinesResponse
    | undefined
  >(
    IPC_CHANNELS.automationsCapabilityPackageInstall,
    async (_event, request) => {
      if (!isCapabilityPackageInstallRequest(request))
        throw new Error('The capability package install request is invalid.');
      // The account check stays with main's signed-in Cloud account; a
      // removal names no package, so it has none.
      if (request.stage === undefined) {
        validateId(request.localAutomationId, 'automation id');
        if (request.remove !== true && request.source === 'curated')
          await assertCanopyCloudCapability(AUTOMATION_CATALOG_CAPABILITY);
      } else if (request.source === 'curated')
        await assertCanopyCloudCapability(AUTOMATION_CATALOG_CAPABILITY);
      // CAN-9910 (W622): every stage goes through core-daemon; main does the
      // stage's work as the automation store's owner host.
      return automationManageDaemon.installCapabilityPackage(request);
    },
  );
  registerIpcHandler<
    [VerifyAutomationSharedPipelinePinRequest],
    PipelineShareInstallPin
  >(IPC_CHANNELS.automationsSharedPipelinePinVerify, async (_event, request) =>
    verifySharedPipelineAutomationInstallPin(
      request.remoteId,
      request.installPin,
    ),
  );
  registerIpcHandler<
    [ResolveAutomationSharedPipelinePinRequest],
    ResolvedAutomationSharedPipelinePin
  >(IPC_CHANNELS.automationsSharedPipelinePinResolve, async (_event, request) =>
    resolveSharedPipelinePinForCaller(request),
  );
  registerIpcHandler<
    [ApproveAutomationSharedPipelineReviewRequest],
    AutomationMutationResponse
  >(
    IPC_CHANNELS.automationsSharedPipelineReviewApprove,
    async (event, request) => {
      if (!isRecord(request) || typeof request.id !== 'string') {
        return { ok: false, error: 'Automation id is required.' };
      }
      try {
        validateId(request.id, 'automation id');
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
      if (request.runNow !== undefined && typeof request.runNow !== 'boolean') {
        return { ok: false, error: 'runNow must be a boolean.' };
      }
      const pinError = approvalPinError(request.installPin);
      if (pinError) return { ok: false, error: pinError };
      const installPin = PipelineSharedInstallPinSchema.safeParse(
        request.installPin,
      );
      if (!installPin.success)
        return { ok: false, error: INVALID_APPROVAL_PIN };
      // CAN-9910 (W622): through core-daemon, which admits it only for a
      // schedule its store holds; the approver stays in main.
      try {
        return await automationManageDaemon.approveSharedPipelineReview(
          {
            id: request.id,
            installPin: installPin.data,
            ...(request.runNow !== undefined && { runNow: request.runNow }),
          },
          formSaveCaller(event.sender),
        );
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
  );
}
