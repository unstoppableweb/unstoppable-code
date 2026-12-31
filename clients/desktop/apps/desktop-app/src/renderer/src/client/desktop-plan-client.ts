import {
  DetectedPlanListResultSchema,
  DetectedPlanScanResultSchema,
  DetectedPlanUpdateResultSchema,
  PlanGetResultSchema,
  PlanImportResultSchema,
  PlanListResultSchema,
  PlanWriteResultSchema,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';
import {
  isTrackedPlanData,
  type CreateTrackedPlanRequest,
  type DeleteTrackedPlanRequest,
  type DetectedPlanEntry,
  type DetectedPlanUpdateRequest,
  type DetectedPlansListRequest,
  type DetectedPlansScanRequest,
  type DetectedPlansScanResponse,
  type ImportTrackedPlanRequest,
  type TrackedPlanData,
  type TrackedPlanGetRequest,
  type TrackedPlanListRequest,
  type TrackedPlanListWithSkippedResult,
  type UpdateTrackedPlanRequest,
} from '@canopy/desktop-shared/types';
import {
  detectedPlanScanParams,
  detectedPlanUpdateParams,
  trackedPlanImportParams,
  trackedPlanCreateParams,
  trackedPlanUpdateParams,
} from '@canopy/desktop-shared/lib/tracked-plan-params';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isCoworkChatTarget } from '../lib/cowork';
import { toSourceFileRootId } from '../lib/plans/tracked-plan-sources';
import {
  chatFailurePlace,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import {
  committedTooLarge,
  instructOnce,
  isRemoteWindow,
  outcomeUnknown,
  query,
  refusedForSize,
  requestTooLarge,
  valueOf,
  type RelayReply,
} from './relay-call';

function scopeOf(request: TrackedPlanListRequest): {
  projectId: string;
  worktreeId: string;
} {
  return { projectId: request.projectId, worktreeId: request.worktreeId };
}

async function listOverChannels(
  request: TrackedPlanListRequest,
): Promise<TrackedPlanListWithSkippedResult> {
  const plans = window.api.activity.plans;
  if (typeof plans.listWithSkipped !== 'function')
    return { plans: await plans.list(request) };
  try {
    return await plans.listWithSkipped(request);
  } catch (error) {
    reportClientAppError(error);
    return { plans: await plans.list(request) };
  }
}

export function refusePairedTask(request: {
  readonly projectId: string;
}): void {
  if (isPairedComputerId(request.projectId))
    throw new Error('Plans of a task on another computer are read-only here.');
}

export async function listTrackedPlans(
  request: TrackedPlanListRequest,
): Promise<TrackedPlanListWithSkippedResult> {
  refusePairedTask(request);
  if (isRemoteWindow()) return listOverChannels(request);
  const reply = await query('core.plan.list', { scope: scopeOf(request) });
  if (refusedForSize(reply)) return listOverChannels(request);
  const listed = PlanListResultSchema.parse(valueOf(reply));
  const plans: TrackedPlanData[] = [];
  for (const record of listed.plans)
    if (isTrackedPlanData(record)) plans.push(record);
  const skipped = (listed.skipped ?? 0) + listed.plans.length - plans.length;
  return skipped > 0 ? { plans, skipped } : { plans };
}

export async function getTrackedPlan(
  request: TrackedPlanGetRequest,
): Promise<TrackedPlanData | null> {
  refusePairedTask(request);
  if (isRemoteWindow()) return window.api.activity.plans.get(request);
  const reply = await query('core.plan.get', {
    scope: scopeOf(request),
    planId: request.planId,
  });
  if (refusedForSize(reply)) return window.api.activity.plans.get(request);
  const { plan } = PlanGetResultSchema.parse(valueOf(reply));
  return plan && isTrackedPlanData(plan) ? plan : null;
}

export async function listDetectedPlans(
  request: DetectedPlansListRequest,
): Promise<DetectedPlanEntry[]> {
  refusePairedTask(request);
  if (isRemoteWindow()) return window.api.activity.detectedPlans.list(request);
  const reply = await query('core.plan.detected.list', {
    scope: scopeOf(request),
  });
  if (refusedForSize(reply))
    return window.api.activity.detectedPlans.list(request);
  return DetectedPlanListResultSchema.parse(valueOf(reply)).detected;
}

async function readBackDetectedPlans(
  request: DetectedPlansListRequest,
): Promise<DetectedPlanEntry[]> {
  try {
    return await listDetectedPlans(request);
  } catch (error) {
    reportClientAppError(error);
    return window.api.activity.detectedPlans.list(request);
  }
}

const DETECTED_UPDATE_BACKOFF_MS = [50, 150, 400, 1_000, 2_000, 4_000];

async function readBack<T>(
  reply: RelayReply,
  read: () => Promise<T | undefined>,
): Promise<T> {
  try {
    const stored = await read();
    if (stored !== undefined) return stored;
  } catch (error) {
    reportClientAppError(error);
  }
  valueOf(reply);
  throw new Error('An unsettled write reply was not a failure.');
}

function unsettled(reply: RelayReply): boolean {
  return committedTooLarge(reply) || outcomeUnknown(reply);
}

function writtenPlan(record: PlanRecord | null): TrackedPlanData {
  if (!record || !isTrackedPlanData(record))
    throw new Error('The stored plan could not be read.');
  return record;
}

export async function createTrackedPlan(
  request: CreateTrackedPlanRequest,
): Promise<TrackedPlanData> {
  refusePairedTask(request);
  if (isRemoteWindow()) return window.api.activity.plans.create(request);
  const planId =
    request.id ??
    (request.source === 'cursor' && request.proposalRequestId
      ? undefined
      : crypto.randomUUID());
  const reply = await instructOnce(
    'core.plan.create',
    trackedPlanCreateParams(scopeOf(request), {
      ...request,
      ...(planId ? { id: planId } : {}),
    }),
  );
  if (unsettled(reply))
    return readBack(
      reply,
      async () =>
        (planId && (await getTrackedPlan({ ...scopeOf(request), planId }))) ||
        (request.proposalRequestId
          ? (await listTrackedPlans(scopeOf(request))).plans.find((plan) =>
              plan.revisions.some(
                (revision) =>
                  revision.proposalRequestId === request.proposalRequestId,
              ),
            )
          : undefined),
    );
  return writtenPlan(PlanWriteResultSchema.parse(valueOf(reply)).plan);
}

export async function updateTrackedPlan(
  request: UpdateTrackedPlanRequest,
  intent?: 'implement',
): Promise<TrackedPlanData | null> {
  refusePairedTask(request);
  if (intent === 'implement' || isRemoteWindow())
    return window.api.activity.plans.update(request);
  const reply = await instructOnce(
    'core.plan.update',
    trackedPlanUpdateParams(scopeOf(request), request),
  );
  const { proposalRequestId } = request;
  if (unsettled(reply))
    return readBack(reply, async () => {
      const plan = await getTrackedPlan({
        ...scopeOf(request),
        planId: request.planId,
      });
      return !proposalRequestId ||
        plan?.revisions.some(
          (revision) => revision.proposalRequestId === proposalRequestId,
        )
        ? plan
        : undefined;
    });
  const { plan } = PlanWriteResultSchema.parse(valueOf(reply));
  return plan ? writtenPlan(plan) : null;
}

export async function deleteTrackedPlan(
  request: DeleteTrackedPlanRequest,
): Promise<void> {
  refusePairedTask(request);
  if (isRemoteWindow()) return window.api.activity.plans.delete(request);
  valueOf(
    await instructOnce('core.plan.delete', {
      scope: scopeOf(request),
      planId: request.planId,
    }),
  );
}

export async function importTrackedPlan(
  request: ImportTrackedPlanRequest,
  worktreeRootRepoId?: string,
): Promise<TrackedPlanData | null> {
  refusePairedTask(request);
  const { filePath, originChatId } = request;
  if (isRemoteWindow() || !filePath || originChatId !== undefined) {
    const { plan, originChatNotTold } =
      await window.api.activity.plans.import(request);
    if (originChatNotTold && originChatId !== undefined)
      raiseActionFailure(
        chatFailurePlace({ ...scopeOf(request), chatId: originChatId }),
        {
          source: 'chat-plan-import-untold',
          message:
            'The plan was saved, but this chat may not know about it. Mention the plan in your next message.',
        },
      );
    return plan;
  }
  const params = trackedPlanImportParams(scopeOf(request), {
    ...request,
    filePath,
  });
  const sentAt = Date.now();
  const reply = await instructOnce('core.plan.import', params);
  if (outcomeUnknown(reply))
    return readBack(reply, async () => {
      const imported = (await listTrackedPlans(scopeOf(request))).plans.filter(
        (plan) =>
          plan.source === 'imported' &&
          plan.sourceFilePath === params.path &&
          plan.sourceRepoId !== undefined &&
          toSourceFileRootId(plan.sourceRepoId, worktreeRootRepoId) ===
            toSourceFileRootId(params.repoId, worktreeRootRepoId) &&
          Date.parse(plan.createdAt) >= sentAt,
      );
      return imported.length === 1 ? imported[0] : undefined;
    });
  const { plan } = PlanImportResultSchema.parse(valueOf(reply));
  return writtenPlan(plan);
}

export async function scanDetectedPlans(
  request: DetectedPlansScanRequest,
): Promise<DetectedPlansScanResponse> {
  refusePairedTask(request);
  if (isRemoteWindow()) return window.api.activity.detectedPlans.scan(request);
  if (isCoworkChatTarget(request.projectId))
    return { entries: [], newlyDetected: [] };
  const reply = await instructOnce(
    'core.plan.detected.scan',
    detectedPlanScanParams(scopeOf(request), request),
  );
  if (requestTooLarge(reply))
    return window.api.activity.detectedPlans.scan(request);
  if (unsettled(reply))
    return {
      entries: await readBack(reply, async () => {
        const detected = await readBackDetectedPlans(scopeOf(request));
        return detected.length ? detected : undefined;
      }),
      newlyDetected: [],
    };
  const { detected, newlyDetected } = DetectedPlanScanResultSchema.parse(
    valueOf(reply),
  );
  return { entries: detected, newlyDetected };
}

export async function updateDetectedPlan(
  request: DetectedPlanUpdateRequest,
): Promise<DetectedPlanEntry[]> {
  refusePairedTask(request);
  if (isRemoteWindow())
    return window.api.activity.detectedPlans.update(request);
  const { bannerSeen, status, importedPlanId } = request;
  const reply = await instructOnce(
    'core.plan.detected.update',
    detectedPlanUpdateParams(scopeOf(request), request),
    bannerSeen === true && !status && !importedPlanId
      ? DETECTED_UPDATE_BACKOFF_MS
      : [],
  );
  if (unsettled(reply))
    return readBack(reply, async () => {
      const detected = await readBackDetectedPlans(scopeOf(request));
      const entry = detected.find(({ id }) => id === request.entryId);
      return entry &&
        (!status || entry.status === status) &&
        (bannerSeen === undefined || entry.bannerSeen === bannerSeen) &&
        (!importedPlanId || entry.importedPlanId === importedPlanId)
        ? detected
        : undefined;
    });
  return DetectedPlanUpdateResultSchema.parse(valueOf(reply)).detected;
}
