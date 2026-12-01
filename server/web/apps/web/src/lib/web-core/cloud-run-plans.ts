// ---------------------------------------------------------------------------
// Plans in cloud runs (CAN-6327, plan CP-34).
//
// A `plan_ready` run starts from a plan and a `task_ready` run from a task.
// The run service pins the text in the run's start parameters, and the
// portable start carries it to the runner as its launch `event`. The runner's
// host writes it into the run's own folder and hands the steps that file as
// `plan_path` or `task_path`; no path crosses the relay.
//
// The plan comes from a cloud plan (a shared plan the caller may edit), from
// a plan's text (a desktop tracked plan's, for a run started on desktop), or
// from an earlier cloud run of the caller's that kept one, so a run chains on
// from it and revises the same plan.
//
// What a run writes to `plan_path` comes back as `owner.plan.*` requests,
// which the web core answers as the run's owner (ADR 31: the runner never
// calls the web core). `owner.plan.update` records a new revision of the
// run's plan; `owner.plan.create` keeps the plan of a run that had none as a
// private cloud plan of the run's initiator, under the client id
// `cloud-run:<executionId>`, so the run's plan is found again without a new
// record. A request naming any other plan is refused. One run's plan writes
// are applied in the order the run raised them, and a start-time create
// (`initial`) keeps nothing once the run keeps a plan, so a start-time write
// the host gave up on never lands over the plan the run's end kept.
// ---------------------------------------------------------------------------

import 'server-only';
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

/** The client id a run keeps its own plan under. */
export function cloudRunPlanLocalId(executionId: string): string {
  return `cloud-run:${executionId}`;
}

/** A plan's id and current text. */
export interface CloudRunPlanText {
  readonly planId: string;
  readonly content: string;
}

/**
 * The cloud plans a run reads and revises, as one person: `principalId` is a
 * web core principal (`user:<externalId>`). The Prisma shared plans in
 * production.
 */
export interface CloudRunPlanStore {
  /** A plan the person may edit, or null when they can't read or edit it. */
  editable(
    principalId: string,
    planId: string,
  ): Promise<CloudRunPlanText | null>;
  /** The plan run `executionId` kept for its initiator, or null when it kept none. */
  runPlan(
    initiatorId: string,
    executionId: string,
  ): Promise<CloudRunPlanText | null>;
  /** Keeps a run's plan as its initiator's private cloud plan; answers its id. */
  createRunPlan(
    initiatorId: string,
    executionId: string,
    content: string,
  ): Promise<string>;
  /** Records `content` as a new revision of the plan; approves it when asked. */
  revise(
    principalId: string,
    planId: string,
    change: { readonly content?: string; readonly approve: boolean },
  ): Promise<void>;
}

/** The start parameters' event: the pinned text, and the plan it revises. */
export type CloudRunStartEvent = WorkerPipelineLaunchEvent;

/** Why the plan a start names can't be used. */
export class CloudRunPlanNotFoundError extends Error {}

/** The plan a start names has no text, so a run has nothing to start from. */
export class CloudRunPlanEmptyError extends Error {}

/** A plan_ready event for `plan`; refused when the plan has no text. */
function planEvent(plan: CloudRunPlanText): CloudRunStartEvent {
  if (plan.content.length === 0) throw new CloudRunPlanEmptyError();
  return { name: 'plan_ready', planText: plan.content, planId: plan.planId };
}

/**
 * The event a `plan_ready` start pins. `fromRun` reads the run a start
 * chains on from, once the service checked the caller may control it.
 */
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
  // The plan the earlier run revised, or the one it kept, as it is now.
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

/** The cloud answer to one owner request of a run. */
export type CloudOwnerAnswer = (
  request: WorkerPipelineHostRequest,
  /** Aborts when the runner withdraws the request. */
  signal?: AbortSignal,
) => Promise<WorkerPipelineHostResult>;

/** The owner requests the web core answers for a run, by action. */
export type CloudOwnerAnswers = Readonly<
  Partial<Record<WorkerPipelineOwnerAction, CloudOwnerAnswer>>
>;

const FOREIGN_PLAN = 'This plan belongs to another workflow run.';
const NOT_KEPT = "The cloud couldn't keep this run's plan.";

function failure(message: string): WorkerPipelineHostResult {
  return { status: 'failure', failureReason: null, message, outputs: {} };
}

/**
 * The web core's answers to one run's `owner.plan.*` requests: its plan
 * writes become revisions of the plan it started from, or of the plan it
 * kept. A run without an initiator keeps none. Use one per run: it applies
 * the run's plan writes one at a time, in the order they arrive. Never
 * throws: a store failure settles as a redacted failure, and the executor
 * goes on.
 */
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
  // The run's plan writes, one at a time in arrival order.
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
        if (run.initiatorId === null)
          return {
            status: 'owner',
            value: { kind: 'plan.create', planId: null },
          };
        // A start-time create keeps nothing once the run keeps a plan.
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
        await plans.revise(run.initiatorId, action.planId, {
          ...(action.content !== undefined && { content: action.content }),
          approve: action.approve,
        });
        return { status: 'owner', value: { kind: 'plan.update' } };
      }),
  };
}

const USER_PRINCIPAL_PREFIX = 'user:';

/**
 * The plan service and what it needs, loaded on first use: it loads the
 * auth stack, which the run service's other callers never need.
 */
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

/** The person a principal names, as the plan service authorizes them. */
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

/** A plan the user may edit, or null; other failures are thrown. */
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

/** The user a principal names, or null when there is none. */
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

/** One revision, written the way desktop's plan sync writes one. */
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
    // The service hashes the snapshot itself; it checks `expectedSnapshotHash`.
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

/** The production store: shared plans, through the plan service's checks. */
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
      // A cloud run has no desktop workspace; its plan names the run.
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
      // Someone else saved it between the read and the write: the run's
      // revision lands on top of theirs, as a run's write to a desktop
      // tracked plan does, and the plan's revisions keep the one it replaces.
      if (!plans.isConflict(error)) throw error;
      await reviseOnce(plans, user, planId, change);
    }
  },
};
