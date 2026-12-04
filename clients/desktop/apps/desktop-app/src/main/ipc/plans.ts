import { randomUUID } from 'node:crypto';
import type { ShareOperationResult } from '@canopy/protocol/sharing';
import { toShareOperationResult } from '../sharing/share-operation-result';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  PLAN_ERROR_CODES,
  PLAN_RESOURCE,
} from '@canopy/protocol/canopy-core/core';
import { CanopyOperationError } from '@canopy/core-runtime';
import { getChatStateService } from '../services/chat-state-service';
import {
  IPC_CHANNELS,
  type CreateTrackedPlanRequest,
  type DeleteTrackedPlanRequest,
  type GenerateTrackedPlanDiagramsRequest,
  type ImportTrackedPlanRequest,
  type ImportTrackedPlanResponse,
  type RefreshTrackedPlanCommentsRequest,
  type SaveTrackedPlanCommentsRequest,
  type ShareTrackedPlanRequest,
  type TrackedPlanData,
  type TrackedPlanGetRequest,
  type TrackedPlanListRequest,
  type TrackedPlanListWithSkippedResult,
  type UnshareTrackedPlanRequest,
  type UpdateTrackedPlanRequest,
} from '@canopy/desktop-shared/types';
import {
  saveTrackedPlanCommentsData,
  shareTrackedPlanData,
  unshareTrackedPlanData,
} from '../services/plans-service';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { withTrackedPlansIpcProjection } from '../canopy-runtime/plan-update-publisher';
import {
  legacyError,
  planCreateParams,
  planImportParams,
  planUpdateParams,
  trackedPlan,
  writtenTrackedPlan,
} from '../canopy-runtime/tracked-plan-projection';
import { assertWritableScope } from '../lib/read-only-scope';
import type { DesktopIpcCallerResolver } from './file-tree';
import {
  queueSharedPlanSync,
  refreshSharedPlanFromServer,
} from '../lib/shared-plan-sync';
import { importTrackedPlanFromPath } from '../lib/plan-import';
import { resolveTrackedPlansFilePath } from '../lib/resolve-worktree';
import { validateId } from '../lib/validation';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { sendToWindow } from '../lib/window-send';
import { showOpenDialogForEvent } from '../lib/dialog-window';
import { registerIpcHandler } from './register';
import { remoteBridgeCommitGuard } from '../remote-control/host/bridge-window';
import {
  assertPlanChangeAuthorized,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';

type PlanDispatcher = Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>;

export function planCaller(
  caller: CanopyCallerDescriptor,
  access: 'read' | 'write',
): CanopyCallerDescriptor {
  return { ...caller, grants: [PLAN_GRANTS[access]] };
}

export function validateScope(request: TrackedPlanListRequest): {
  projectId: string;
  worktreeId: string;
} {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  return { projectId: request.projectId, worktreeId: request.worktreeId };
}

async function projected<Result>(call: () => Promise<Result>): Promise<Result> {
  try {
    return await withTrackedPlansIpcProjection(call);
  } catch (error) {
    throw legacyError(error);
  }
}

export async function listTrackedPlansForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: TrackedPlanListRequest,
): Promise<TrackedPlanListWithSkippedResult> {
  const scope = validateScope(request);
  // Cowork workspaces have no tracked-plan storage (worktree-only feature);
  // shared callers (e.g. the pipeline-runs subscription's plan-event reload)
  // get an empty list instead of a refusal on the cowork surface.
  if (isCoworkWorkspace(scope.projectId)) return { plans: [] };
  return projected(async () => {
    const listed = await dispatcher.query(
      'core.plan.list',
      { scope },
      { caller: planCaller(caller, 'read') },
    );
    const plans: TrackedPlanData[] = [];
    for (const record of listed.plans) {
      const plan = trackedPlan(record);
      if (plan) plans.push(plan);
    }
    const skipped = (listed.skipped ?? 0) + listed.plans.length - plans.length;
    return skipped > 0 ? { plans, skipped } : { plans };
  });
}

export async function getTrackedPlanForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: TrackedPlanGetRequest,
): Promise<TrackedPlanData | null> {
  const scope = validateScope(request);
  validateId(request.planId, 'planId');
  return projected(async () => {
    const { plan } = await dispatcher.query(
      'core.plan.get',
      { scope, planId: request.planId },
      { caller: planCaller(caller, 'read') },
    );
    return trackedPlan(plan);
  });
}

export async function createTrackedPlanForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: CreateTrackedPlanRequest,
): Promise<TrackedPlanData> {
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  const params = planCreateParams(scope, request);
  return projected(async () => {
    const idempotencyKey = randomUUID();
    const { plan } = await dispatcher.instruction('core.plan.create', params, {
      caller: planCaller(caller, 'write'),
      metadata: { idempotencyKey },
    });
    return writtenTrackedPlan(plan);
  });
}

export async function updateTrackedPlanForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: UpdateTrackedPlanRequest,
  /** A remote controller's pairing, captured at the handler's entry. */
  canCommit?: ChatPairingCheck,
): Promise<TrackedPlanData | null> {
  assertPlanChangeAuthorized(canCommit);
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  validateId(request.planId, 'planId');
  const params = planUpdateParams(scope, request);
  if (canCommit) await assertRemoteApprovalDecided(scope, request);
  return projected(async () => {
    // Checked again as the write is issued (CAN-8632).
    assertPlanChangeAuthorized(canCommit);
    const idempotencyKey = randomUUID();
    const { plan } = await dispatcher.instruction('core.plan.update', params, {
      caller: planCaller(caller, 'write'),
      metadata: { idempotencyKey },
    });
    return plan ? writtenTrackedPlan(plan) : null;
  });
}

/**
 * A remote controller's approval bound to the chat review it read (its chat
 * and revision, as the shared resolvePlanExit sends it) records that chat's
 * decision (CAN-8569 part 3a-2): it lands only after the chat committed the
 * decision for this plan and revision, in a chat that isn't read-only, with
 * no newer request waiting. Otherwise it is refused as the plan's revision
 * conflict, before anything is written. An unbound approval (a separate
 * window's renderer approval or Implement, web's plan-level Approve) is
 * unchanged (CAN-8808).
 */
async function assertRemoteApprovalDecided(
  scope: { projectId: string; worktreeId: string },
  request: UpdateTrackedPlanRequest,
): Promise<void> {
  if (
    request.reviewStatus !== 'approved' ||
    request.chatId === undefined ||
    request.expectedRevision === undefined
  )
    return;
  validateId(request.chatId, 'chatId');
  // The chat's committed record only: getState would also recover the
  // worktree's runtime, writing to other chats on a refused approval.
  const { tabs } = await getChatStateService().getCompatibilityTabs(scope, {
    chatIds: [request.chatId],
    pageOnly: true,
  });
  const tab = tabs.find(({ id }) => id === request.chatId);
  if (
    tab &&
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.trackedPlanId === request.planId &&
    tab.trackedPlanReviewStatus === 'approved' &&
    !tab.pendingPlanExit &&
    !tab.pendingPlanExitRequestId &&
    tab.latestRevisionNumber === request.expectedRevision
  )
    return;
  throw new CanopyOperationError({
    kind: 'conflict',
    code: PLAN_ERROR_CODES.REVISION_CONFLICT,
    message: 'The plan changed since it was read.',
    retry: { kind: 'after_refresh', resource: PLAN_RESOURCE },
  });
}

/** Starts or queues a plan's diagrams; a plan the worktree lacks does nothing. */
export async function generateTrackedPlanDiagramsForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: GenerateTrackedPlanDiagramsRequest,
): Promise<void> {
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  validateId(request.planId, 'planId');
  await projected(async () => {
    const idempotencyKey = randomUUID();
    await dispatcher.instruction(
      'core.plan.diagram.generate',
      { scope, planId: request.planId },
      { caller: planCaller(caller, 'write'), metadata: { idempotencyKey } },
    );
  });
}

export async function deleteTrackedPlanForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: DeleteTrackedPlanRequest,
  /** A remote controller's pairing, captured at the handler's entry. */
  canCommit?: ChatPairingCheck,
): Promise<void> {
  assertPlanChangeAuthorized(canCommit);
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  validateId(request.planId, 'planId');
  await projected(async () => {
    // Checked again as the write is issued (CAN-8632).
    assertPlanChangeAuthorized(canCommit);
    const idempotencyKey = randomUUID();
    await dispatcher.instruction(
      'core.plan.delete',
      { scope, planId: request.planId },
      { caller: planCaller(caller, 'write'), metadata: { idempotencyKey } },
    );
  });
}

export async function importTrackedPlanForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: ImportTrackedPlanRequest & { filePath: string },
): Promise<ImportTrackedPlanResponse & { plan: TrackedPlanData }> {
  const scope = validateScope(request);
  const params = planImportParams(scope, request);
  return projected(async () => {
    const idempotencyKey = randomUUID();
    const { plan } = await dispatcher.instruction('core.plan.import', params, {
      caller: planCaller(caller, 'write'),
      metadata: { idempotencyKey },
    });
    return {
      plan: writtenTrackedPlan(plan),
      trackedPlanFilePath: resolveTrackedPlansFilePath(
        scope.projectId,
        scope.worktreeId,
      ),
    };
  });
}

export async function importTrackedPlanFromFile(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: ImportTrackedPlanRequest,
  /** IPC event the request arrived on, so the open panel is owned by the
   * requesting window rather than floating free of the app (CAN-2706). */
  event?: Pick<IpcMainInvokeEvent, 'sender'>,
): Promise<ImportTrackedPlanResponse> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  const { filePath } = request;
  if (filePath?.trim()) {
    return importTrackedPlanForIpc(dispatcher, caller, {
      ...request,
      filePath,
    });
  }
  const selection = await showOpenDialogForEvent(event, {
    title: 'Import plan document',
    properties: ['openFile'],
    filters: [{ name: 'Plan documents', extensions: ['md', 'txt'] }],
  });
  if (selection.canceled || selection.filePaths.length === 0) {
    return {
      plan: null,
      trackedPlanFilePath: resolveTrackedPlansFilePath(
        request.projectId,
        request.worktreeId,
      ),
    };
  }
  // A dialog-picked file may be anywhere, which no portable path can name, so
  // this branch still creates in process (CAN-4165 debt).
  return importTrackedPlanFromPath({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    filePath: selection.filePaths[0],
    initiationSource: request.initiationSource,
    allowAbsolutePath: true,
  });
}

/** The window's tracked plan share, which App Advisor's plan.share shares (CAN-6003). */
export async function shareTrackedPlanForWindow(
  request: ShareTrackedPlanRequest,
): Promise<ShareOperationResult<TrackedPlanData | null>> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.planId, 'planId');
  if (request.teamId !== undefined) {
    validateId(request.teamId, 'teamId');
  }
  if (request.organizationId !== undefined) {
    validateId(request.organizationId, 'organizationId');
  }
  return toShareOperationResult(() => shareTrackedPlanData(request));
}

/** Stop sharing the window's tracked plan, which App Advisor's plan.unshare calls (CAN-5904). */
export async function unshareTrackedPlanForWindow(
  request: UnshareTrackedPlanRequest,
): Promise<ShareOperationResult<TrackedPlanData | null>> {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.planId, 'planId');
  return toShareOperationResult(() => unshareTrackedPlanData(request));
}

export function registerPlansHandlers(
  getWindow: () => BrowserWindow | null,
  dispatcher: PlanDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  registerIpcHandler<[TrackedPlanListRequest], TrackedPlanData[]>(
    IPC_CHANNELS.trackedPlansList,
    async (event, request) =>
      (await listTrackedPlansForIpc(dispatcher, resolveCaller(event), request))
        .plans,
  );

  registerIpcHandler<
    [TrackedPlanListRequest],
    TrackedPlanListWithSkippedResult
  >(IPC_CHANNELS.trackedPlansListWithSkipped, (event, request) =>
    listTrackedPlansForIpc(dispatcher, resolveCaller(event), request),
  );

  registerIpcHandler<[TrackedPlanGetRequest], TrackedPlanData | null>(
    IPC_CHANNELS.trackedPlansGet,
    (event, request) =>
      getTrackedPlanForIpc(dispatcher, resolveCaller(event), request),
  );

  registerIpcHandler<[CreateTrackedPlanRequest], TrackedPlanData>(
    IPC_CHANNELS.trackedPlansCreate,
    (event, request) =>
      createTrackedPlanForIpc(dispatcher, resolveCaller(event), request),
  );

  registerIpcHandler<[UpdateTrackedPlanRequest], TrackedPlanData | null>(
    IPC_CHANNELS.trackedPlansUpdate,
    (event, request) =>
      updateTrackedPlanForIpc(
        dispatcher,
        resolveCaller(event),
        request,
        remoteBridgeCommitGuard(event.sender),
      ),
  );

  registerIpcHandler<[DeleteTrackedPlanRequest], void>(
    IPC_CHANNELS.trackedPlansDelete,
    (event, request) =>
      deleteTrackedPlanForIpc(
        dispatcher,
        resolveCaller(event),
        request,
        remoteBridgeCommitGuard(event.sender),
      ),
  );

  registerIpcHandler<[SaveTrackedPlanCommentsRequest], TrackedPlanData | null>(
    IPC_CHANNELS.trackedPlansSaveComments,
    async (_event, request) => {
      const updated = await saveTrackedPlanCommentsData(request);
      if (updated) {
        sendToWindow(getWindow(), IPC_CHANNELS.trackedPlansUpdated, {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          plan: updated,
        });
        // Propagate the owner's comments to a shared plan so the teammate can
        // see them (no-op when the plan isn't shared).
        queueSharedPlanSync(updated, 'plan');
      }
      return updated;
    },
  );

  registerIpcHandler<[GenerateTrackedPlanDiagramsRequest], void>(
    IPC_CHANNELS.trackedPlansGenerateDiagrams,
    (event, request) =>
      generateTrackedPlanDiagramsForIpc(
        dispatcher,
        resolveCaller(event),
        request,
      ),
  );

  registerIpcHandler<
    [ShareTrackedPlanRequest],
    ShareOperationResult<TrackedPlanData | null>
  >(IPC_CHANNELS.trackedPlansShare, (_event, request) =>
    shareTrackedPlanForWindow(request),
  );

  registerIpcHandler<
    [UnshareTrackedPlanRequest],
    ShareOperationResult<TrackedPlanData | null>
  >(IPC_CHANNELS.trackedPlansUnshare, (_event, request) =>
    unshareTrackedPlanForWindow(request),
  );

  registerIpcHandler<[ImportTrackedPlanRequest], ImportTrackedPlanResponse>(
    IPC_CHANNELS.trackedPlansImport,
    async (event, request) => {
      const response = await importTrackedPlanFromFile(
        dispatcher,
        resolveCaller(event),
        request,
        event,
      );
      if (response.plan) {
        sendToWindow(getWindow(), IPC_CHANNELS.trackedPlansUpdated, {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          plan: response.plan,
        });
      }
      return response;
    },
  );

  registerIpcHandler<
    [RefreshTrackedPlanCommentsRequest],
    TrackedPlanData | null
  >(IPC_CHANNELS.trackedPlansRefreshComments, async (_event, request) => {
    validateId(request.projectId, 'projectId');
    validateId(request.worktreeId, 'worktreeId');
    validateId(request.planId, 'planId');
    // refreshSharedPlanFromServer emits trackedPlansUpdated itself when the
    // merge changes anything; the returned plan lets the caller update eagerly.
    return refreshSharedPlanFromServer({
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      planId: request.planId,
    });
  });
}
