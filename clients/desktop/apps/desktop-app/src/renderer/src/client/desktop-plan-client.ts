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

/*
 * The main window's plan reads and plan writes, as core.plan calls through
 * the renderer relay (CAN-4165 PRs 7a, 7b and 7c). They answer what the tracked-plans and
 * detected-plans channels answer. A remote window can't use the relay (its
 * channel is blocked there), so it keeps the channels, which reach the
 * computer it shows; a read too large for the relay does too.
 * shortcut: a scope this large reads twice, until bounded plan reads (a
 * summary list plus each plan's body on request) replace the whole-scope list.
 */

function scopeOf(request: TrackedPlanListRequest): {
  projectId: string;
  worktreeId: string;
} {
  return { projectId: request.projectId, worktreeId: request.worktreeId };
}

/**
 * The list over the channels, for a remote window or a scope too large for
 * the relay: the host's count of records it left out
 * (CAN-6666), or the plain list from a host on an older release, which
 * refuses the newer read.
 */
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

/** A worktree's tracked plans, and how many stored records were left out. */
/**
 * A task on another computer reads its plans from that computer, read only
 * (CAN-7777): no plan read or write here reaches this computer for it.
 */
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

/** The plan, or null when the scope has none by that id. */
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

/** A worktree's detected plan files. */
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

/**
 * A worktree's detected plan files, read back after a committed write: over
 * the channel when the relay's read fails, since only a write never falls
 * back.
 */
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

/*
 * A banner dismissal, about 7.6 s: the banner sends every pending dismissal
 * at once, past the relay's 32-call cap, and each waits here for admission.
 */
const DETECTED_UPDATE_BACKOFF_MS = [50, 150, 400, 1_000, 2_000, 4_000];

/*
 * A keyed write its reply didn't settle: it committed with a reply too large
 * to cross, or its outcome was lost (a deadline, a closed session, a
 * cancelled join or a lost reply), so it is never re-sent (CAN-8382). What
 * `read` finds stored is the answer, with no rollback; a read that fails or
 * finds nothing to answer (undefined) keeps the reply's own error.
 */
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

/** Its reply doesn't settle it, so what is stored answers it. */
function unsettled(reply: RelayReply): boolean {
  return committedTooLarge(reply) || outcomeUnknown(reply);
}

/** The plan a write stored, which the main window can only show if tracked. */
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
  // Its own id lets a create whose reply is too large read its plan back. A
  // Cursor proposal without one merges into its chat's pending plan, so it
  // keeps none and is found by its proposal request instead.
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
    // A proposal re-save answers the plan its request already stored, which
    // may have another id, so it is found by that request instead.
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

/** The updated plan, or null when the scope has none by that id. */
export async function updateTrackedPlan(
  request: UpdateTrackedPlanRequest,
): Promise<TrackedPlanData | null> {
  refusePairedTask(request);
  if (isRemoteWindow()) return window.api.activity.plans.update(request);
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
      // A proposal counts as saved only once its revision is stored, so the
      // chat's proposal recovery still re-saves one that never landed.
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
  // A lost outcome stays unknown: core.plan.get answers null for a record it
  // can't read as well as for one that's gone, so no read confirms a delete.
  // A delete that landed still reaches the window through its push.
  valueOf(
    await instructOnce('core.plan.delete', {
      scope: scopeOf(request),
      planId: request.planId,
    }),
  );
}

/**
 * The imported plan. Browsing for the file (no path) stays on the channel:
 * a file the native dialog picks may be anywhere, which no portable path
 * names (CAN-4165 5a debt). Null when the person cancels that dialog.
 * `worktreeRootRepoId` is the repo id that names the worktree root: the
 * workspace's own id in a single-repo workspace.
 */
export async function importTrackedPlan(
  request: ImportTrackedPlanRequest,
  worktreeRootRepoId?: string,
): Promise<TrackedPlanData | null> {
  refusePairedTask(request);
  const { filePath } = request;
  // The host queues an origin chat's instruction itself (CAN-9225).
  if (isRemoteWindow() || !filePath || request.originChatId !== undefined)
    return (await window.api.activity.plans.import(request)).plan;
  const params = trackedPlanImportParams(scopeOf(request), {
    ...request,
    filePath,
  });
  // Main stamps createdAt in milliseconds on this machine's clock, after it.
  const sentAt = Date.now();
  const reply = await instructOnce('core.plan.import', params);
  // Core mints the id, so the stored import is the one plan of that file and
  // repository created since the send; none, or several, leaves the outcome
  // unknown. Main stores the repo as sent, or the worktree root's as the root.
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

/**
 * The scan's whole list and what it added. A cowork chat has no detected
 * plans, so it answers nothing without asking, as the channel does.
 */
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
  // Nothing ran, so the channel, which has no cap, scans it instead. Only a
  // scan: an update is small, and a write that ran never falls back.
  if (requestTooLarge(reply))
    return window.api.activity.detectedPlans.scan(request);
  // Its additions are in the list read back; no caller reads newlyDetected.
  if (unsettled(reply))
    return {
      // The list answers [] for a store it can't read, so an empty list stays
      // unknown rather than seed the cache as empty.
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

/** The worktree's detected plans after the update. */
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
    // Only a bannerSeen-only write may wait out a busy relay: it only ever
    // sets true, so a late copy undoes nothing a newer write did.
    bannerSeen === true && !status && !importedPlanId
      ? DETECTED_UPDATE_BACKOFF_MS
      : [],
  );
  if (unsettled(reply))
    return readBack(reply, async () => {
      const detected = await readBackDetectedPlans(scopeOf(request));
      // The list answers [] for a store it can't read, so only the entry with
      // every sent field applied confirms the update.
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
