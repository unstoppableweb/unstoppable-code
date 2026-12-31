import 'server-only';
import { workerPipelineOwnerRequestRevision } from '@canopy/protocol/canopy-core';
import type {
  CloudPipelineRunPlan,
  WorkerPipelineHostRequest,
  WorkerPipelineHostResult,
  WorkerPipelineLaunchEvent,
  WorkerPipelineOwnerAction,
} from '@canopy/protocol/canopy-core';
import {
  derivePlanTitle,
  type SharedPlanCreateRequest,
  type SharedPlanUpdateRequest,
} from '@canopy/protocol/plans';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { SharedPlanRecord } from '@/lib/plans/plan-api';

export function cloudRunPlanLocalId(executionId: string): string {
  return `cloud-run:${executionId}`;
}

export interface CloudRunPlanText {
  readonly planId: string;
  readonly content: string;
}

export interface CloudRunPlanStore {
  editable(
    principalId: string,
    planId: string,
  ): Promise<CloudRunPlanText | null>;
  runPlan(
    initiatorId: string,
    executionId: string,
  ): Promise<CloudRunPlanText | null>;
  createRunPlan(
    initiatorId: string,
    executionId: string,
    content: string,
  ): Promise<string>;
  revise(
    principalId: string,
    planId: string,
    change: { readonly content?: string; readonly approve: boolean },
  ): Promise<void>;
}

export type CloudRunStartEvent = WorkerPipelineLaunchEvent;

export class CloudRunPlanNotFoundError extends Error {}

export class CloudRunPlanEmptyError extends Error {}

function planEvent(plan: CloudRunPlanText): CloudRunStartEvent {
  if (plan.content.length === 0) throw new CloudRunPlanEmptyError();
  return { name: 'plan_ready', planText: plan.content, planId: plan.planId };
}

export async function resolveCloudRunPlan(
  plans: CloudRunPlanStore,
  principalId: string,
  plan: CloudPipelineRunPlan,
  fromRun: (executionId: string) => Promise<{
    readonly initiatorId: string | null;
    readonly event: CloudRunStartEvent | undefined;
  } | null>,
): Promise<CloudRunStartEvent> {
  if ('text' in plan) return { name: 'plan_ready', planText: plan.text };
  if ('planId' in plan) {
    const found = await plans.editable(principalId, plan.planId);
    if (found === null) throw new CloudRunPlanNotFoundError();
    return planEvent(found);
  }
  const source = await fromRun(plan.fromExecutionId);
  if (source === null) throw new CloudRunPlanNotFoundError();
  const planId =
    source.event?.name === 'plan_ready' ? source.event.planId : undefined;
  const kept =
    planId !== undefined
      ? await plans.editable(principalId, planId)
      : source.initiatorId === null
        ? null
        : await plans
            .runPlan(source.initiatorId, plan.fromExecutionId)
            .then((own) =>
              own === null ? null : plans.editable(principalId, own.planId),
            );
  if (kept !== null) return planEvent(kept);
  if (planId === undefined && source.event?.name === 'plan_ready')
    return { name: 'plan_ready', planText: source.event.planText };
  throw new CloudRunPlanNotFoundError();
}

export type CloudOwnerAnswer = (
  request: WorkerPipelineHostRequest,
  signal?: AbortSignal,
) => Promise<WorkerPipelineHostResult>;

export type CloudOwnerAnswers = Readonly<
  Partial<Record<WorkerPipelineOwnerAction, CloudOwnerAnswer>>
>;

const FOREIGN_PLAN = 'This plan belongs to another workflow run.';
const NOT_KEPT = "The cloud couldn't keep this run's plan.";

function isOversizedPlan(
  action: Parameters<typeof workerPipelineOwnerRequestRevision>[0],
): boolean {
  return workerPipelineOwnerRequestRevision(action) !== undefined;
}

function failure(message: string): WorkerPipelineHostResult {
  return { status: 'failure', failureReason: null, message, outputs: {} };
}

export function cloudRunPlanAnswers(
  run: {
    readonly executionId: string;
    readonly initiatorId: string | null;
    readonly event: CloudRunStartEvent | undefined;
  },
  plans: CloudRunPlanStore,
): CloudOwnerAnswers {
  const startPlanId =
    run.event?.name === 'plan_ready' ? run.event.planId : undefined;
  const ownPlanId = async (): Promise<string | undefined> =>
    run.initiatorId === null
      ? undefined
      : (await plans.runPlan(run.initiatorId, run.executionId))?.planId;
  let writes: Promise<unknown> = Promise.resolve();
  const settle = (
    answer: () => Promise<WorkerPipelineHostResult>,
  ): Promise<WorkerPipelineHostResult> => {
    const result = writes.then(answer).catch(() => failure(NOT_KEPT));
    writes = result;
    return result;
  };
  return {
    'owner.plan.create': (request) =>
      settle(async () => {
        const { request: action } = request;
        if (action.action !== 'owner.plan.create') return failure(FOREIGN_PLAN);
        if (isOversizedPlan(action)) return failure(NOT_KEPT);
        if (run.initiatorId === null)
          return {
            status: 'owner',
            value: { kind: 'plan.create', planId: null },
          };
        const kept =
          startPlanId ??
          (action.initial === true ? await ownPlanId() : undefined);
        const planId =
          kept ??
          (await plans.createRunPlan(
            run.initiatorId,
            run.executionId,
            action.content,
          ));
        return { status: 'owner', value: { kind: 'plan.create', planId } };
      }),
    'owner.plan.update': (request) =>
      settle(async () => {
        const { request: action } = request;
        if (action.action !== 'owner.plan.update' || run.initiatorId === null)
          return failure(FOREIGN_PLAN);
        if (
          action.planId !== startPlanId &&
          action.planId !== (await ownPlanId())
        )
          return failure(FOREIGN_PLAN);
        if (isOversizedPlan(action)) return failure(NOT_KEPT);
        await plans.revise(run.initiatorId, action.planId, {
          ...(action.content !== undefined && { content: action.content }),
          approve: action.approve,
        });
        return { status: 'owner', value: { kind: 'plan.update' } };
      }),
  };
}

const USER_PRINCIPAL_PREFIX = 'user:';

async function planService() {
  const [service, api, errors, auth, session, { prisma }] = await Promise.all([
    import('@/lib/plans/plan-service'),
    import('@/lib/plans/plan-api'),
    import('@/lib/plans/plan-errors'),
    import('@/lib/shared-resources/shared-resource-auth'),
    import('@/lib/plans/plan-web-session'),
    import('@/lib/prisma'),
  ]);
  return {
    createSharedPlan: service.createSharedPlan,
    loadReadableSharedPlanRecord: service.loadReadableSharedPlanRecord,
    updateSharedPlan: service.updateSharedPlan,
    toSharedPlanDetail: api.toSharedPlanDetail,
    isConflict: (error: unknown): boolean =>
      error instanceof errors.PlanServiceError && error.status === 409,
    isNotFound: (error: unknown): boolean =>
      error instanceof errors.PlanServiceError && error.status === 404,
    canMutateSharedResource: auth.canMutateSharedResource,
    getCanopyApiUserById: session.getCanopyApiUserById,
    prisma,
  };
}
type PlanService = Awaited<ReturnType<typeof planService>>;

async function userOf(
  plans: PlanService,
  principalId: string,
): Promise<CurrentCanopyApiUser> {
  if (!principalId.startsWith(USER_PRINCIPAL_PREFIX))
    throw new CloudRunPlanNotFoundError();
  const { prisma, getCanopyApiUserById } = plans;
  const row = await prisma.user.findUnique({
    where: { externalId: principalId.slice(USER_PRINCIPAL_PREFIX.length) },
    select: { id: true },
  });
  const user = row === null ? null : await getCanopyApiUserById(row.id);
  if (user === null) throw new CloudRunPlanNotFoundError();
  return user;
}

async function editableRecord(
  plans: PlanService,
  user: CurrentCanopyApiUser,
  planId: string,
): Promise<SharedPlanRecord | null> {
  try {
    const record = await plans.loadReadableSharedPlanRecord(user, planId);
    return plans.canMutateSharedResource(user, record) ? record : null;
  } catch (error) {
    if (plans.isNotFound(error)) return null;
    throw error;
  }
}

async function userOrNull(
  plans: PlanService,
  principalId: string,
): Promise<CurrentCanopyApiUser | null> {
  try {
    return await userOf(plans, principalId);
  } catch (error) {
    if (error instanceof CloudRunPlanNotFoundError) return null;
    throw error;
  }
}

async function reviseOnce(
  plans: PlanService,
  user: CurrentCanopyApiUser,
  planId: string,
  change: { readonly content?: string; readonly approve: boolean },
): Promise<void> {
  const record = await editableRecord(plans, user, planId);
  if (record === null) throw new CloudRunPlanNotFoundError();
  const detail = plans.toSharedPlanDetail(record, user);
  const content = change.content ?? record.content;
  const body: SharedPlanUpdateRequest = {
    clientLocalPlanId: record.clientLocalPlanId,
    workspaceLocalId: record.workspaceLocalId,
    worktreeLocalId: record.worktreeLocalId,
    title: record.title,
    content,
    source: record.source,
    reviewStatus: change.approve ? 'approved' : detailReviewStatus(record),
    localRevisionNumber: record.localRevisionNumber,
    localCreatedAt: record.createdAt.toISOString(),
    localUpdatedAt: new Date().toISOString(),
    ...(detail.diagrams === undefined ? {} : { diagrams: detail.diagrams }),
    repositories: detail.repositories,
    snapshotHash: record.snapshotHash,
    expectedSnapshotHash: record.snapshotHash,
  };
  await plans.updateSharedPlan(user, planId, JSON.stringify(body));
}

function detailReviewStatus(record: {
  readonly reviewStatus: string;
}): SharedPlanUpdateRequest['reviewStatus'] {
  return record.reviewStatus === 'approved' ||
    record.reviewStatus === 'dismissed' ||
    record.reviewStatus === 'pending'
    ? record.reviewStatus
    : 'pending';
}

export const PRISMA_CLOUD_RUN_PLAN_STORE: CloudRunPlanStore = {
  async editable(principalId, planId) {
    const plans = await planService();
    const user = await userOrNull(plans, principalId);
    const record =
      user === null ? null : await editableRecord(plans, user, planId);
    return record === null
      ? null
      : { planId: record.externalId, content: record.content };
  },

  async runPlan(initiatorId, executionId) {
    const plans = await planService();
    const user = await userOrNull(plans, initiatorId);
    if (user === null) return null;
    const row = await plans.prisma.sharedPlan.findUnique({
      where: {
        createdByUserId_clientLocalPlanId: {
          createdByUserId: user.id,
          clientLocalPlanId: cloudRunPlanLocalId(executionId),
        },
      },
      select: { externalId: true, content: true },
    });
    return row === null
      ? null
      : { planId: row.externalId, content: row.content };
  },

  async createRunPlan(initiatorId, executionId, content) {
    const plans = await planService();
    const user = await userOf(plans, initiatorId);
    const now = new Date().toISOString();
    const body: SharedPlanCreateRequest = {
      clientLocalPlanId: cloudRunPlanLocalId(executionId),
      workspaceLocalId: 'cloud',
      worktreeLocalId: executionId,
      title: derivePlanTitle(content),
      content,
      source: 'pipeline',
      reviewStatus: 'approved',
      localRevisionNumber: 1,
      localCreatedAt: now,
      localUpdatedAt: now,
      repositories: [],
      snapshotHash: '-',
      shareScope: 'private',
    };
    return (await plans.createSharedPlan(user, JSON.stringify(body))).id;
  },

  async revise(principalId, planId, change) {
    const plans = await planService();
    const user = await userOf(plans, principalId);
    try {
      await reviseOnce(plans, user, planId, change);
    } catch (error) {
      if (!plans.isConflict(error)) throw error;
      await reviseOnce(plans, user, planId, change);
    }
  },
};
