import type { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  PLAN_ERROR_CODES,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type DetectedPlanEntry,
  type DetectedPlanUpdateRequest,
  type DetectedPlansListRequest,
  type DetectedPlansScanRequest,
  type DetectedPlansScanResponse,
} from '@canopy/desktop-shared/types';
import {
  detectedPlanScanParams,
  detectedPlanUpdateParams,
} from '@canopy/desktop-shared/lib/tracked-plan-params';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  withTrackedPlansIpcProjection,
  type DetectedPlansChannelPush,
} from '../canopy-runtime/plan-update-publisher';
import { legacyError } from '../canopy-runtime/tracked-plan-projection';
import { validateId } from '../lib/validation';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { sendToWindow } from '../lib/window-send';
import type { DesktopIpcCallerResolver } from './file-tree';
import { planCaller, validateScope } from './plans';
import { registerIpcHandler } from './register';

type PlanDispatcher = Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>;

async function projected<Result>(
  call: () => Promise<Result>,
  pushDetected?: DetectedPlansChannelPush,
): Promise<Result> {
  try {
    return await withTrackedPlansIpcProjection(call, pushDetected);
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === PLAN_ERROR_CODES.DAMAGED_STATE &&
      types.isNativeError(error.runtimeCause)
    )
      throw error.runtimeCause;
    throw legacyError(error);
  }
}

export async function listDetectedPlansForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: DetectedPlansListRequest,
): Promise<DetectedPlanEntry[]> {
  const scope = validateScope(request);
  if (isCoworkWorkspace(scope.projectId)) return [];
  return projected(
    async () =>
      (
        await dispatcher.query(
          'core.plan.detected.list',
          { scope },
          { caller: planCaller(caller, 'read') },
        )
      ).detected,
  );
}

export async function scanDetectedPlansForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: DetectedPlansScanRequest,
  pushDetected?: DetectedPlansChannelPush,
): Promise<DetectedPlansScanResponse> {
  const scope = validateScope(request);
  validateId(request.chatId, 'chatId');
  if (isCoworkWorkspace(scope.projectId))
    return { entries: [], newlyDetected: [] };
  return projected(async () => {
    const { detected, newlyDetected } = await dispatcher.instruction(
      'core.plan.detected.scan',
      detectedPlanScanParams(scope, request),
      {
        caller: planCaller(caller, 'write'),
        metadata: { idempotencyKey: randomUUID() },
      },
    );
    return { entries: detected, newlyDetected };
  }, pushDetected);
}

export async function updateDetectedPlanForIpc(
  dispatcher: PlanDispatcher,
  caller: CanopyCallerDescriptor,
  request: DetectedPlanUpdateRequest,
  pushDetected?: DetectedPlansChannelPush,
): Promise<DetectedPlanEntry[]> {
  const scope = validateScope(request);
  validateId(request.entryId, 'entryId');
  if (request.importedPlanId !== undefined) {
    validateId(request.importedPlanId, 'importedPlanId');
  }
  return projected(
    async () =>
      (
        await dispatcher.instruction(
          'core.plan.detected.update',
          detectedPlanUpdateParams(scope, request),
          {
            caller: planCaller(caller, 'write'),
            metadata: { idempotencyKey: randomUUID() },
          },
        )
      ).detected,
    pushDetected,
  );
}

export function registerDetectedPlansHandlers(
  getWindow: () => BrowserWindow | null,
  dispatcher: PlanDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  registerIpcHandler<[DetectedPlansScanRequest], DetectedPlansScanResponse>(
    IPC_CHANNELS.detectedPlansScan,
    (event, request) =>
      scanDetectedPlansForIpc(
        dispatcher,
        resolveCaller(event),
        request,
        (pushed) => {
          sendToWindow(getWindow(), IPC_CHANNELS.detectedPlansUpdated, pushed);
        },
      ),
  );

  registerIpcHandler<[DetectedPlansListRequest], DetectedPlanEntry[]>(
    IPC_CHANNELS.detectedPlansList,
    (event, request) =>
      listDetectedPlansForIpc(dispatcher, resolveCaller(event), request),
  );

  registerIpcHandler<[DetectedPlanUpdateRequest], DetectedPlanEntry[]>(
    IPC_CHANNELS.detectedPlansUpdate,
    (event, request) =>
      updateDetectedPlanForIpc(
        dispatcher,
        resolveCaller(event),
        request,
        (pushed) => {
          sendToWindow(getWindow(), IPC_CHANNELS.detectedPlansUpdated, pushed);
        },
      ),
  );
}
