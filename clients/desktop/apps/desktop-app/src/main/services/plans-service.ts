import type {
  CreateTrackedPlanRequest,
  RemoteControlPlanSummary,
  SaveTrackedPlanCommentsRequest,
  ShareTrackedPlanRequest,
  UnshareTrackedPlanRequest,
  TrackedPlanData,
  TrackedPlanGetRequest,
  TrackedPlanListRequest,
} from '@canopy/desktop-shared/types';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  listTrackedPlans,
  saveTrackedPlanComments,
} from '../lib/plan-persistence';
import { validateId } from '../lib/validation';
import { shareTrackedPlan, unshareTrackedPlan } from '../lib/shared-plan-sync';
import { assertWritableScope } from '../lib/read-only-scope';
import { desktopPlanOperations } from '../canopy-runtime/plan-operations';
import {
  planToRemoteControlEntity,
  toPlanSummary,
} from './plan-remote-control-projection';

export { planToRemoteControlEntity };

function withCurrentPlanOwner(plan: TrackedPlanData): TrackedPlanData {
  return {
    ...plan,
    worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
  };
}

function withCurrentTrackedPlanOwner(
  plan: TrackedPlanData | null,
): TrackedPlanData | null {
  return plan ? withCurrentPlanOwner(plan) : null;
}

function validateWorktreeIds(request: TrackedPlanListRequest): void {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
}

export async function listPlans(
  request: TrackedPlanListRequest,
): Promise<RemoteControlPlanSummary[]> {
  validateWorktreeIds(request);
  const plans = await listTrackedPlans(request.projectId, request.worktreeId);
  return plans.map((plan) => toPlanSummary(withCurrentPlanOwner(plan)));
}

export function readTrackedPlanData(
  request: TrackedPlanGetRequest,
): Promise<TrackedPlanData | null> {
  return desktopPlanOperations.get(request);
}

export function createTrackedPlanData(
  request: CreateTrackedPlanRequest,
): Promise<TrackedPlanData> {
  return desktopPlanOperations.create(request);
}

export async function saveTrackedPlanCommentsData(
  request: SaveTrackedPlanCommentsRequest,
): Promise<TrackedPlanData | null> {
  validateId(request.projectId, 'projectId');
  assertWritableScope(request.projectId);
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.planId, 'planId');
  const plan = await saveTrackedPlanComments(request);
  return withCurrentTrackedPlanOwner(plan);
}

export async function shareTrackedPlanData(
  request: ShareTrackedPlanRequest,
): Promise<TrackedPlanData | null> {
  validateWorktreeIds(request);
  assertWritableScope(request.projectId);
  validateId(request.planId, 'planId');
  const plan = await shareTrackedPlan(request);
  return withCurrentTrackedPlanOwner(plan);
}

export async function unshareTrackedPlanData(
  request: UnshareTrackedPlanRequest,
): Promise<TrackedPlanData | null> {
  validateWorktreeIds(request);
  assertWritableScope(request.projectId);
  validateId(request.planId, 'planId');
  const plan = await unshareTrackedPlan(request);
  return withCurrentTrackedPlanOwner(plan);
}
