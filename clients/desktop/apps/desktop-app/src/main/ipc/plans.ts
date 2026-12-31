import { assertWindowPress } from '../lib/window-press';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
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
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { IpcAppErrorRejection } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { readSessionChatScope } from '../services/session-chat-scope-reads';
import {
  readHostedTurnSettings,
  type HostedTurnField,
} from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { logMainProcessWarn } from '../lib/main-process-logging';

import {
  IPC_CHANNELS,
  type PersistedChatTab,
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
  type TrackedPlanListEntry,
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
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import {
  pairedTaskOpen,
  PairedChatRefusedError,
} from '../remote-control/host/paired-chat-access';
import { withTrackedPlansIpcProjection } from '../canopy-runtime/plan-update-publisher';
import { asOneSend } from '../canopy-runtime/service-overload-repeat';
import { servePlanDiagramOwnerRequests } from '../lib/daemon-plan-diagram-route';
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
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { registerIpcHandler } from './register';
import {
  remoteBridgeCommitGuard,
  remoteBridgeIsOneWindow,
} from '../remote-control/host/bridge-window';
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

function planReadScope(
  caller: CanopyCallerDescriptor,
  request: TrackedPlanListRequest,
): { projectId: string; worktreeId: string } {
  const scope = validateScope(request);
  if (!pairedTaskOpen(scope) && remoteBridgeOfCaller(caller))
    throw new PairedChatRefusedError();
  return scope;
}

export async function listTrackedPlansForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: TrackedPlanListRequest,
): Promise<TrackedPlanListWithSkippedResult> {
  const scope = planReadScope(caller, request);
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

function remotePlanCard(plan: TrackedPlanData): TrackedPlanListEntry {
  return {
    id: plan.id,
    projectId: plan.projectId,
    worktreeId: plan.worktreeId,
    source: plan.source,
    title: plan.title,
    content: plan.content,
    reviewStatus: plan.reviewStatus,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    latestRevisionNumber: plan.latestRevisionNumber,
    latestProposalRequestId: plan.revisions.find(
      (revision) => revision.revisionNumber === plan.latestRevisionNumber,
    )?.proposalRequestId,
    approvedAt: plan.approvedAt,
    dismissedAt: plan.dismissedAt,
    hidden: plan.hidden,
    proposalChatId: plan.proposalChatId,
    revisions: [],
    linkedExecutionIds: [],
  };
}

export async function getTrackedPlanForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: TrackedPlanGetRequest,
): Promise<TrackedPlanData | null> {
  const scope = planReadScope(caller, request);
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
  canCommit?: ChatPairingCheck,
): Promise<TrackedPlanData> {
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  if (
    canCommit &&
    request.id !== undefined &&
    request.proposalRequestId !== undefined
  )
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message:
        'Another computer can create a plan for a proposal only under a new id.',
      retry: { kind: 'never' },
    });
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
  canCommit?: ChatPairingCheck,
): Promise<TrackedPlanData | null> {
  assertPlanChangeAuthorized(canCommit);
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  validateId(request.planId, 'planId');
  const params = planUpdateParams(scope, request);
  if (request.reviewStatus === 'approved' && request.chatId !== undefined) {
    validateId(request.chatId, 'chatId');
    const { checkTerminalPlanTarget, TERMINAL_PLAN_REFUSALS } =
      await import('../services/plan-terminal-send');
    try {
      await checkTerminalPlanTarget(
        { ...scope, chatId: request.chatId },
        caller,
        canCommit !== undefined,
        request.expectedRevision,
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !TERMINAL_PLAN_REFUSALS.includes(error.message)
      )
        throw error;
      throw new IpcAppErrorRejection(
        `Error: ${error.message}`,
        undefined,
        error,
      );
    }
  }
  if (canCommit) await assertRemoteApprovalDecided(scope, request);
  const implementing =
    request.reviewStatus === 'approved' &&
    request.chatId !== undefined &&
    !(canCommit && request.expectedRevision !== undefined)
      ? await assertImplementationStarts(
          { ...scope, chatId: request.chatId },
          caller,
          request.planId,
        )
      : undefined;
  const updated = await projected(async () => {
    assertPlanChangeAuthorized(canCommit);
    if (!canCommit && 'composerOwner' in request)
      assertWindowPress(request.composerOwner);
    const idempotencyKey = randomUUID();
    const { plan } = await dispatcher.instruction('core.plan.update', params, {
      caller: planCaller(caller, 'write'),
      metadata: { idempotencyKey },
    });
    return plan ? writtenTrackedPlan(plan) : null;
  });
  if (updated) implementing?.(updated);
  return updated;
}

async function assertImplementationStarts(
  chat: { projectId: string; worktreeId: string; chatId: string },
  caller: CanopyCallerDescriptor,
  planId: string,
): Promise<((approved: TrackedPlanData) => void) | undefined> {
  const [{ implementationRefusal }, { holdPlanApproval }, { getTrackedPlan }] =
    await Promise.all([
      import('../services/plan-hosted-send'),
      import('../services/plan-approval-hold'),
      import('../lib/plan-persistence'),
    ]);
  const refusal = await implementationRefusal(chat, caller);
  if (refusal !== undefined)
    throw new IpcAppErrorRejection(
      `Error: ${refusal}`,
      undefined,
      new Error(refusal),
      {
        status: 'failed_precondition',
        retry: { kind: 'never' },
        effects: 'none',
      },
    );
  const before = await getTrackedPlan(chat.projectId, chat.worktreeId, planId);
  if (!before || before.reviewStatus === 'approved') return undefined;
  return ({ latestRevisionNumber }) =>
    holdPlanApproval(chat, caller, {
      planId,
      revisionNumber: latestRevisionNumber,
      recordWas: before,
    });
}

const APPROVAL_READ_TIMEOUT_MS = 5_000;
const APPROVAL_RETRY_MS = 300;

type ApprovalChat = Pick<
  PersistedChatTab,
  | 'kind'
  | 'readOnly'
  | 'trackedPlanId'
  | 'trackedPlanReviewStatus'
  | 'latestRevisionNumber'
  | 'pendingPlanExit'
  | 'pendingPlanExitRequestId'
>;

const APPROVAL_CHAT_FIELDS = [
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'latestRevisionNumber',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
] as const satisfies readonly HostedTurnField[];

function approvalNotChecked(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: "Couldn't approve this plan. Its chat can't be checked yet.",
    retry: { kind: 'never' },
  });
}

async function readApprovalChat(
  scope: { projectId: string; worktreeId: string },
  chatId: string,
): Promise<ApprovalChat | undefined> {
  const { projectId, worktreeId } = scope;
  let row: PersistedChatTab | undefined;
  try {
    const readRow = (): ReturnType<typeof readSessionChatScope> =>
      readSessionChatScope(projectId, worktreeId, { chatIds: [chatId] });
    const { tabsFile } = await readRow().catch(async () => {
      await sleep(APPROVAL_RETRY_MS);
      return readRow();
    });
    row = tabsFile.tabs.find(({ id }) => id === chatId);
  } catch (error) {
    logMainProcessWarn("[plans] Could not read an approval's chat", {
      kind:
        error instanceof CanopyOperationError ? error.payload.kind : 'other',
    });
    throw approvalNotChecked();
  }
  if (!row) return undefined;
  const readPlan = (): ReturnType<typeof readHostedTurnSettings> =>
    readHostedTurnSettings(
      { ...scope, chatId },
      { timeoutMs: APPROVAL_READ_TIMEOUT_MS },
    );
  let read = await readPlan();
  if (read.status === 'unread') {
    await sleep(APPROVAL_RETRY_MS);
    read = await readPlan();
  }
  if (read.status === 'missing') return undefined;
  if (
    read.status !== 'read' ||
    APPROVAL_CHAT_FIELDS.some(
      (field) =>
        !read.answered.includes(field) || read.unreadable.includes(field),
    )
  )
    throw approvalNotChecked();
  const { stored } = read;
  return {
    kind: row.kind,
    readOnly: row.readOnly,
    trackedPlanId: stored.trackedPlanId,
    trackedPlanReviewStatus: stored.trackedPlanReviewStatus,
    latestRevisionNumber: stored.latestRevisionNumber,
    pendingPlanExit: stored.pendingPlanExit,
    pendingPlanExitRequestId: stored.pendingPlanExitRequestId,
  };
}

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
  if (!pairedTaskOpen(scope)) throw new PairedChatRefusedError();
  const { chatId } = request;
  const tab = await asOneSend(() => readApprovalChat(scope, chatId));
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
  canCommit?: ChatPairingCheck,
): Promise<void> {
  assertPlanChangeAuthorized(canCommit);
  const scope = validateScope(request);
  assertWritableScope(scope.projectId);
  validateId(request.planId, 'planId');
  await projected(async () => {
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
  return importTrackedPlanFromPath({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    filePath: selection.filePaths[0],
    initiationSource: request.initiationSource,
    allowAbsolutePath: true,
  });
}

async function queueImportInstruction(
  scope: { projectId: string; worktreeId: string },
  chatId: string,
  plan: TrackedPlanData,
  canCommit: ChatPairingCheck | undefined,
): Promise<void> {
  const instruction = {
    id: `plan-import-${plan.id}-${Date.now()}`,
    text: `The user imported the plan document at ${plan.sourceFilePath ?? plan.title} as a tracked plan. Reference this plan when continuing.`,
  };
  const { appendDaemonChatInstruction } =
    await import('../canopy-runtime/daemon-chat-sessions-route');
  await appendDaemonChatInstruction({ ...scope, chatId }, instruction, {
    ...(canCommit && { canCommitSettings: canCommit }),
  });
}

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
  registerIpcHandler<[TrackedPlanListRequest], TrackedPlanListEntry[]>(
    IPC_CHANNELS.trackedPlansList,
    async (event, request) => {
      const { plans } = await listTrackedPlansForIpc(
        dispatcher,
        resolveCaller(event),
        request,
      );
      return remoteBridgeIsOneWindow(event.sender)
        ? plans.map(remotePlanCard)
        : plans;
    },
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
      createTrackedPlanForIpc(
        dispatcher,
        resolveCaller(event),
        request,
        remoteBridgeCommitGuard(event.sender),
      ),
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
  servePlanDiagramOwnerRequests();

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
      const { projectId, worktreeId, originChatId, alreadyTrackedPlanId } =
        request;
      if (originChatId !== undefined) {
        validateId(originChatId, 'originChatId');
        assertWritableScope(projectId);
      }
      const canCommit = remoteBridgeCommitGuard(event.sender);
      const response =
        alreadyTrackedPlanId === undefined
          ? await importTrackedPlanFromFile(
              dispatcher,
              resolveCaller(event),
              request,
              event,
            )
          : {
              plan: await getTrackedPlanForIpc(
                dispatcher,
                resolveCaller(event),
                {
                  projectId,
                  worktreeId,
                  planId: alreadyTrackedPlanId,
                },
              ),
              trackedPlanFilePath: resolveTrackedPlansFilePath(
                projectId,
                worktreeId,
              ),
            };
      if (response.plan && alreadyTrackedPlanId === undefined) {
        sendToWindow(getWindow(), IPC_CHANNELS.trackedPlansUpdated, {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          plan: response.plan,
        });
      }
      const { plan } = response;
      if (plan && originChatId !== undefined)
        try {
          await queueImportInstruction(
            { projectId, worktreeId },
            originChatId,
            plan,
            canCommit,
          );
        } catch (error) {
          reportMainAppError(error);
          return { ...response, originChatNotTold: true };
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
    return refreshSharedPlanFromServer({
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      planId: request.planId,
    });
  });
}
