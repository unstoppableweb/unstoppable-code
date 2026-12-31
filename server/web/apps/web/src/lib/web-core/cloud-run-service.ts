import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CLOUD_MODEL_PREFLIGHT_ITEMS_MAX,
  CLOUD_MODEL_UNCONFIRMED_CODE,
  CLOUD_RUNS_STOPPED_CODE,
  CLOUD_PIPELINE_RUN_EVENTS,
  CloudPipelineRunCheckoutSchema,
  CloudPipelineRunPlanSchema,
  CloudModelChoicesSchema,
  CloudModelPreflightParamsSchema,
  CloudModelSaveParamsSchema,
  OperationOriginSchema,
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
  WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
  WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX,
  WorkerPipelineDefinitionPinSchema,
  WorkerPipelineLaunchEventSchema,
  WorkerPipelineLaunchInputsSchema,
  isTerminalOperationStatus,
  type WorkerPipelineChildTarget,
  type CanopyJsonValue,
  type CloudModelChoice,
  type CloudModelPreflightItem,
  type CloudModelPreflightResult,
  type CloudModelSavedState,
  type OperationOwner,
  type PipelineDefinition,
  type WorkerPipelinePortableLaunch,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  getTriggerTypes,
  parsePipelineText,
  serializePipelineDocument,
  type Pipeline,
} from '@canopy/pipeline-interop';
import { hasCloudModelSteps } from '@canopy/pipeline-interop/cloud-model-preflight';
import {
  CLOUD_CHILD_ITEM_SEPARATOR,
  CloudChildWorkflowsTooLarge,
  applyChildCloudModelChoices,
  applyCloudRunModelChoices,
  cloudChildWorkflowResolver,
  findCloudRunModelItems,
  isRunPipelineStep,
} from '@canopy/pipeline-interop/cloud-child-workflows';
import { BUNDLED_CLOUD_WORKFLOWS } from '@canopy/pipeline-interop/bundled-cloud-workflows.generated';
import {
  preflightCloudRun,
  type CloudRunRefusal,
} from '@canopy/pipeline-interop/cloud-preflight';
import {
  normalizePipelineScopes,
  reachableExecutionContexts,
} from '@canopy/pipeline-interop/scope';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import {
  PIPELINE_SANDBOX_VCPU_SIZES,
  resolvePipelineSandboxSize,
  type PipelineSandboxLimits,
} from '@canopy/pipeline-interop/sandbox-size';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { cloudRunOwnerSandboxLimits } from '@/lib/web-core/cloud-run-limits';
import { PRISMA_CLOUD_RUN_LOCATIONS } from '@/lib/web-core/cloud-run-location-source';
import {
  PRISMA_CLOUD_RUN_PROJECT_DEFINITIONS,
  type CloudRunProjectDefinitionRead,
  type CloudRunProjectDefinitionRef,
} from '@/lib/web-core/cloud-run-project-definitions';
import {
  CloudRunLocationSchema,
  cloudRunScopeOf,
  type CloudRunLocation,
  type CloudRunLocationResolver,
  type CloudRunPinnedHead,
} from '@/lib/web-core/cloud-run-location';
import type { CloudRunCheckoutResolver } from '@/lib/web-core/cloud-run-checkout';
import {
  WEB_CORE_KEY_REUSED_MESSAGE,
  WebCoreError,
  refuse,
} from '@/lib/web-core/operations';
import {
  CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW,
  CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE,
  definitionDeclaresWorkflowOnly,
} from './cloud-schedule-approval';
import {
  WEB_CORE_PIPELINE_RUN_KIND,
  WEB_CORE_START_PARAMS_MAX_BYTES,
  admitWebCoreAdmissionsWithin,
  createWebCoreOperation,
  enqueueWebCoreAdmission,
  findWebCoreOperationByReceipt,
  countLiveWebCoreDelegatedRuns,
  getWebCoreAdmission,
  getWebCoreOperation,
  releaseWebCoreAdmission,
  updateWebCoreOperation,
  type WebCoreAdmissionEntry,
  type WebCoreOperationCreate,
  type WebCoreOperationUpdate,
  type WebCoreOperationView,
} from '@/lib/web-core/run-records';
import {
  admissionQueueKeyOf,
  decideRunControl,
  decideRunOwnerMembership,
  operationOwnerOf,
  runOwnerContext,
  type CloudRunAccount,
} from '@/lib/web-core/cloud-run-owner-policy';
import {
  PRISMA_CLOUD_RUN_DEFINITION_SOURCES,
  PROJECT_DEFINITION_PREFIX,
  createCloudRunDefinitionGet,
  projectDefinitionPath,
  projectRunDefinition,
  type CloudRunDefinitionGet,
} from '@/lib/web-core/cloud-run-definitions';
import {
  PRISMA_CLOUD_RUN_WORKFLOW_SNAPSHOTS,
  withWorkflowSnapshots,
} from '@/lib/web-core/cloud-run-workflow-snapshots';
import { cloudPipelineRunsEnabled } from '@/lib/web-core/cloud-pipeline-flag';
import {
  WEB_CORE_CLOUD_RUN_ACCOUNT_CAP,
  cloudRunAccountCap,
  cloudRunsStoppedForBrand,
} from '@/lib/web-core/cloud-run-admin-settings';
import { CloudRunAgentChatSchema } from '@/lib/web-core/cloud-run-agent-chat';
import {
  CLOUD_RUN_CHILD_CHAIN_MAX,
  CLOUD_RUN_CHILD_KINDS,
  cloudRunChildStartOf,
} from './cloud-run-child-start';
import {
  CloudRunCapabilitiesSchema,
  resolveCloudRunCapabilitiesFor,
  type CloudRunCapabilityCaller,
  type CloudRunCapabilities,
  type CloudRunCapabilityResolution,
} from '@/lib/web-core/cloud-run-capabilities';
import { loggerFor } from '@/lib/logger';
import {
  PRISMA_CLOUD_MODEL_CHOICE_STORE,
  WEB_CORE_CLOUD_RUN_MODEL_SOURCE,
  type CloudModelChoiceKey,
  type CloudModelChoiceStore,
  type CloudRunModelSource,
  type SavedCloudModelChoices,
} from '@/lib/web-core/cloud-run-models';
import {
  CloudRunPlanEmptyError,
  CloudRunPlanNotFoundError,
  PRISMA_CLOUD_RUN_PLAN_STORE,
  resolveCloudRunPlan,
  type CloudRunPlanStore,
  type CloudRunStartEvent,
} from '@/lib/web-core/cloud-run-plans';

export { WEB_CORE_CLOUD_RUN_ACCOUNT_CAP };

export const CLOUD_RUN_WAITING_REASONS = {
  limit: 'admission_limit',
  pressure: 'admission_pressure',
} as const;

const id = z.string().min(1).max(512);

export const CloudRunStartRequestSchema = z
  .strictObject({
    definitionId: id,
    owner: z.string().max(64),
    inputs: WorkerPipelineLaunchInputsSchema.default({}),
    eventName: z.enum(CLOUD_PIPELINE_RUN_EVENTS).optional(),
    plan: CloudPipelineRunPlanSchema.optional(),
    task: z
      .strictObject({
        text: z
          .string()
          .min(1)
          .refine(
            (text) =>
              Buffer.byteLength(text, 'utf8') <=
              WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
          ),
      })
      .optional(),
    scheduleId: id.optional(),
    modelChoices: z
      .strictObject({
        definitionHash: z.string().length(64),
        policyFingerprint: z.string().length(64),
        choices: CloudModelChoicesSchema,
      })
      .optional(),
    origin: OperationOriginSchema,
    agent: CloudRunAgentChatSchema.optional(),
    callerChat: CloudRunAgentChatSchema.optional(),
    place: z
      .strictObject({ projectId: id, worktreeId: id.optional() })
      .optional(),
    checkout: CloudPipelineRunCheckoutSchema.optional(),
    idempotencyKey: id,
  })
  .refine(
    (request) => request.place === undefined || request.checkout === undefined,
    'A start names a place or a pushed branch, not both.',
  );
export type CloudRunStartRequest = z.input<typeof CloudRunStartRequestSchema>;
type CloudRunStartRequestParsed = z.output<typeof CloudRunStartRequestSchema>;

export const CloudRunModelRequestSchema = CloudModelPreflightParamsSchema;
export type CloudRunModelRequest = z.input<typeof CloudRunModelRequestSchema>;

export const CloudRunModelSaveRequestSchema = CloudModelSaveParamsSchema;
export type CloudRunModelSaveRequest = z.input<
  typeof CloudRunModelSaveRequestSchema
>;

export const CloudRunIsolatedJobStartSchema = z.strictObject({
  prefix: z
    .string()
    .regex(
      /^web-core-runs\/[^/]{1,512}\/\d{1,12}\/isolated-jobs\/[0-9a-f-]{36}\/$/,
    ),
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  request: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    byteSize: z.number().int().positive(),
  }),
  logicalJobId: id,
});

export const CloudRunStartParamsSchema = z
  .strictObject({
    version: z.literal(1),
    definitionId: id,
    source: z.enum(['shared', 'curated', 'project', 'user']),
    owner: z.string().max(64),
    eventName: z.enum(CLOUD_PIPELINE_RUN_EVENTS),
    event: WorkerPipelineLaunchEventSchema.optional(),
    inputs: z.record(z.string(), z.string()),
    runScope: z.enum(['global', 'directory', 'worktree']),
    location: CloudRunLocationSchema.optional(),
    document: z.string(),
    scheduleId: id.optional(),
    modelChoices: z
      .array(
        z.strictObject({
          itemKey: z.string(),
          modelId: z.string(),
          from: z.string(),
        }),
      )
      .optional(),
    definitionContentHash: z.string().optional(),
    rerunSourceId: id.optional(),
    projectDefinition: z
      .strictObject({
        repository: z.string().min(3).max(201),
        commitSha: z.string().regex(/^[0-9a-f]{40}$/),
        path: z.string().min(1).max(512),
      })
      .optional(),
    sandbox: z
      .strictObject({
        vcpus: z.union(
          PIPELINE_SANDBOX_VCPU_SIZES.map((size) => z.literal(size)),
        ),
        memoryBytes: z.number().int().positive(),
        source: z.enum([
          'scope_default',
          'organization_default',
          'author_hint',
          'organization_max',
        ]),
      })
      .optional(),
    agentOrigin: CloudRunAgentChatSchema.optional(),
    callerChat: CloudRunAgentChatSchema.optional(),
    capabilities: CloudRunCapabilitiesSchema.optional(),
    child: z
      .strictObject({
        parentExecutionId: id,
        rootExecutionId: id,
        hostExecutionId: id,
        placement: z.literal('own_sandbox'),
        kind: z.enum(CLOUD_RUN_CHILD_KINDS),
      })
      .optional(),
    pipelineId: id.optional(),
    isolatedJob: CloudRunIsolatedJobStartSchema.optional(),
  })
  .refine(
    (start) => (start.child === undefined) === (start.pipelineId === undefined),
    'A child run names its workflow, and only a child run does.',
  )
  .refine(
    (start) => cloudRunScopeOf(start.location) === start.runScope,
    'A run scope names its place: none for a global run.',
  )
  .refine(
    (start) =>
      (start.isolatedJob === undefined) === (start.child?.kind !== 'job'),
    'A job child names its variant, and only a job child does.',
  );
export type CloudRunStartParams = z.output<typeof CloudRunStartParamsSchema>;

export function cloudRunLaunchEvent(
  start: CloudRunStartParams,
): Pick<WorkerPipelinePortableLaunch, 'event' | 'ownerBound'> {
  return start.event === undefined
    ? {}
    : { event: start.event, ownerBound: true };
}

export interface CloudRunStartResult {
  readonly operation: WebCoreOperationView;
  readonly admission: WebCoreAdmissionEntry['state'];
  readonly replayed: boolean;
}

export type CloudRunReplayControl = 'resume' | 'retry' | 'rerun';

export interface CloudRunReplayAuthorization {
  readonly operation: WebCoreOperationView;
  readonly start: CloudRunStartParams;
  readonly pin: CloudRunDefinitionPin;
}

export type CloudRunDefinitionPin = z.output<
  typeof WorkerPipelineDefinitionPinSchema
>;

export interface CloudRunChildStartRequest {
  readonly root: WebCoreOperationView;
  readonly parentOperationId: string;
  readonly hostOperationId: string;
  readonly childExecutionId: string;
  readonly pipelineId: string;
  readonly document: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly target: WorkerPipelineChildTarget;
  readonly kind: (typeof CLOUD_RUN_CHILD_KINDS)[number];
  readonly modelChoices?: readonly CloudModelChoice[];
  readonly isolatedJob?: z.output<typeof CloudRunIsolatedJobStartSchema> & {
    readonly location: CloudRunLocation;
    readonly eventName: CloudRunStartParams['eventName'];
    readonly event?: CloudRunStartParams['event'];
  };
}

export const CLOUD_RUN_DELEGATED_CHILDREN_MAX = 8;

export const CLOUD_RUN_DELEGATED_TREE_MAX = 16;

export function cloudRunDelegatedQueueKey(hostOperationId: string): string {
  return `${DELEGATED_QUEUE_PREFIX}${hostOperationId.toLowerCase()}`;
}

const DELEGATED_QUEUE_PREFIX = 'delegated:';

export function isCloudRunDelegatedQueueKey(queueKey: string): boolean {
  return queueKey.startsWith(DELEGATED_QUEUE_PREFIX);
}

export interface CloudRunStore {
  findByReceipt: typeof findWebCoreOperationByReceipt;
  create(
    input: WebCoreOperationCreate,
  ): Promise<{ readonly operation: WebCoreOperationView; created: boolean }>;
  get(operationId: string): Promise<WebCoreOperationView | null>;
  update(input: WebCoreOperationUpdate): Promise<WebCoreOperationView>;
  enqueue(
    operationId: string,
    queueKey: string,
    now: Date,
  ): Promise<WebCoreAdmissionEntry>;
  admitWithin(queueKey: string, now: Date): Promise<string[]>;
  admission(operationId: string): Promise<WebCoreAdmissionEntry | null>;
  release(operationId: string, now: Date): Promise<boolean>;
  liveDelegated(rootOperationId: string): Promise<number>;
}

export interface CloudRunServiceDeps {
  readonly store: CloudRunStore;
  readonly definitions: CloudRunDefinitionGet;
  readonly models: CloudRunModelSource;
  readonly modelChoices: CloudModelChoiceStore;
  readonly plans: CloudRunPlanStore;
  readonly enabled: (session: WebCoreSession) => Promise<boolean>;
  readonly stopped?: (brandId: string) => Promise<boolean>;
  readonly scheduleFiringOpen?: (firingId: string) => Promise<boolean>;
  readonly scheduleFiringGuard?: (
    firingId: string,
  ) => NonNullable<WebCoreOperationCreate['guard']>;
  readonly pressured: () => Promise<boolean>;
  readonly sandboxLimits?: (
    owner: OperationOwner,
  ) => Promise<PipelineSandboxLimits | null>;
  readonly capabilities: (
    caller: CloudRunCapabilityCaller,
    pipeline: Pipeline,
  ) => Promise<CloudRunCapabilityResolution>;
  readonly capabilityDelivery: boolean;
  readonly locations?: CloudRunLocationResolver;
  readonly checkouts?: CloudRunCheckoutResolver;
  readonly projectDefinitions?: CloudRunProjectDefinitionRead;
  readonly runLocations?: ReadonlySet<CloudRunLocation['kind']>;
  readonly now: () => Date;
}

function withoutAgentOrigin(start: CloudRunStartParams): CloudRunStartParams {
  const rest = { ...start };
  delete rest.agentOrigin;
  delete rest.callerChat;
  return rest;
}

function withoutPinnedHead(start: CloudRunStartParams): CloudRunStartParams {
  if (start.location?.kind !== 'worktree' || start.location.head === undefined)
    return start;
  const location = { ...start.location };
  delete location.head;
  return { ...start, location };
}

const UNAVAILABLE = (): WebCoreError =>
  refuse('capability_unavailable', "Cloud runs aren't available.");

export { CLOUD_RUNS_STOPPED_CODE };
const STOPPED = (): WebCoreError =>
  refuse('capability_unavailable', 'New cloud runs are paused right now.', {
    code: CLOUD_RUNS_STOPPED_CODE,
  });

export function cloudRunAccountOf(session: WebCoreSession): CloudRunAccount {
  return {
    principalId: session.principalId,
    userExternalId: session.user.externalId,
    organizationExternalIds: session.user.organizationExternalIds,
    organizationTeamExternalIds: session.user.organizationTeamExternalIds,
    personalOrganizationExternalId: session.user.personalOrganizationExternalId,
  };
}

const CHILD_WORKFLOWS = cloudChildWorkflowResolver(BUNDLED_CLOUD_WORKFLOWS);

function startsChildWorkflows(pipeline: Pipeline): boolean {
  return Object.values(pipeline.jobs).some(
    (job) => Array.isArray(job.steps) && job.steps.some(isRunPipelineStep),
  );
}

const CHILD_MODELS_UNCONFIRMED =
  "Couldn't start this child workflow. It names models the cloud can't run as written, and no cloud model was chosen for them when the run started. Start the run again to choose them, or run it on This computer.";

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

type CloudRunEventName = (typeof CLOUD_PIPELINE_RUN_EVENTS)[number];

function childEventOf(pipeline: Pipeline): CloudRunEventName {
  const triggers = getTriggerTypes(pipeline.on);
  return !triggers.includes('dispatch') && triggers.includes('workflow')
    ? 'workflow'
    : 'dispatch';
}

function eventNameFor(
  definition: PipelineDefinition,
  requested: CloudRunEventName | undefined,
): CloudRunEventName | null {
  const declared = definition.triggerTypes;
  const eventName =
    requested ??
    (declared.includes('workflow') && !declared.includes('dispatch')
      ? 'workflow'
      : 'dispatch');
  return declared.includes(eventName) ? eventName : null;
}

const log = loggerFor('web-core');

const EVENT_REFUSALS: Readonly<Record<CloudRunEventName, string>> = {
  dispatch: "This workflow can't be started by hand.",
  workflow: "This workflow can't be started from the Workflows page.",
  plan_ready: "This workflow doesn't start from a plan.",
  task_ready: "This workflow doesn't start from a task.",
};

const REFUSALS_LISTED_MAX = 50;
const USES_LISTED_MAX_LENGTH = 256;

function refusalDetails(refusals: readonly CloudRunRefusal[]): CanopyJsonValue {
  return {
    ...(refusals.length > REFUSALS_LISTED_MAX
      ? { unlisted: refusals.length - REFUSALS_LISTED_MAX }
      : {}),
    refusals: refusals.slice(0, REFUSALS_LISTED_MAX).map((refusal) => ({
      reason: refusal.reason,
      parityId: refusal.parityId,
      message: refusal.message,
      ...(refusal.jobId === undefined ? {} : { jobId: refusal.jobId }),
      ...(refusal.stepIndex === undefined
        ? {}
        : { stepIndex: refusal.stepIndex }),
      ...(refusal.uses === undefined
        ? {}
        : { uses: refusal.uses.slice(0, USES_LISTED_MAX_LENGTH) }),
    })),
  };
}

export interface CloudRunService {
  preflightModels(
    session: WebCoreSession,
    request: CloudRunModelRequest,
  ): Promise<CloudModelPreflightResult>;
  saveModelChoices(
    session: WebCoreSession,
    request: CloudRunModelSaveRequest,
  ): Promise<CloudModelPreflightResult>;
  start(
    session: WebCoreSession,
    request: CloudRunStartRequest,
  ): Promise<CloudRunStartResult>;
  startChild(
    session: WebCoreSession,
    request: CloudRunChildStartRequest,
  ): Promise<CloudRunStartResult>;
  resolveChildCapabilities(
    session: WebCoreSession,
    request: { readonly owner: string; readonly document: string },
  ): Promise<CloudRunCapabilities | null>;
  childModels(
    session: WebCoreSession,
    request: {
      readonly owner: string;
      readonly document: string;
      readonly choices: readonly CloudModelChoice[];
    },
  ): Promise<string | null>;
  authorizeReplay(
    session: WebCoreSession,
    request: {
      readonly operationId: string;
      readonly control: CloudRunReplayControl;
    },
  ): Promise<CloudRunReplayAuthorization>;
  rerun(
    session: WebCoreSession,
    request: {
      readonly operationId: string;
      readonly newOperationId?: string;
      readonly idempotencyKey: string;
    },
  ): Promise<CloudRunStartResult>;
  release(operationId: string): Promise<string[]>;
  readmitChild(operationId: string): Promise<void>;
  admitWaiting(queueKey: string): Promise<string[]>;
}

export function createCloudRunService(
  deps: CloudRunServiceDeps,
): CloudRunService {
  const { store } = deps;
  const servedLocations: ReadonlySet<CloudRunLocation['kind']> =
    deps.runLocations ?? new Set();

  function queueKeyOf(operation: WebCoreOperationView): string {
    const start = cloudRunChildStartOf(operation);
    return operation.record.parentOperationId !== null &&
      start?.child.placement === 'own_sandbox'
      ? cloudRunDelegatedQueueKey(
          start.child.hostExecutionId ?? start.child.rootExecutionId,
        )
      : admissionQueueKeyOf(operation.record.owner);
  }

  async function withinChildChain(parentId: string): Promise<boolean> {
    let id: string | null = parentId;
    for (let depth = 0; depth < CLOUD_RUN_CHILD_CHAIN_MAX; depth += 1) {
      if (id === null) return true;
      const parent = await store.get(id);
      if (parent === null) return false;
      id = parent.record.parentOperationId;
    }
    return false;
  }

  async function markAdmitted(operationIds: readonly string[]): Promise<void> {
    for (const operationId of operationIds) {
      const operation = await store.get(operationId);
      if (operation === null || operation.statusReason === null) continue;
      try {
        await store.update({
          operationId,
          expectedRevision: operation.record.revision,
          status: operation.record.status,
          statusReason: null,
          now: deps.now(),
        });
      } catch {}
    }
  }

  function stopped(session: WebCoreSession): Promise<boolean> {
    return deps.stopped?.(session.brandId) ?? Promise.resolve(false);
  }

  async function drain(queueKey: string): Promise<string[]> {
    if (await deps.pressured()) return [];
    const admitted = await store.admitWithin(queueKey, deps.now());
    await markAdmitted(admitted);
    return admitted;
  }

  async function answer(
    operation: WebCoreOperationView,
    replayed: boolean,
  ): Promise<CloudRunStartResult> {
    const entry = await store.admission(operation.record.operationId);
    if (
      !isTerminalOperationStatus(operation.record.status) &&
      (entry === null || entry.state === 'waiting')
    )
      return admit(operation, replayed);
    return {
      operation: (await store.get(operation.record.operationId)) ?? operation,
      admission: entry?.state ?? 'waiting',
      replayed,
    };
  }

  async function admit(
    operation: WebCoreOperationView,
    replayed: boolean,
  ): Promise<CloudRunStartResult> {
    const operationId = operation.record.operationId;
    const queueKey = queueKeyOf(operation);
    const pressured = await deps.pressured();
    const reason = pressured
      ? CLOUD_RUN_WAITING_REASONS.pressure
      : CLOUD_RUN_WAITING_REASONS.limit;
    const current = (await store.get(operationId)) ?? operation;
    if (
      current.statusReason !== reason &&
      (await store.admission(operationId))?.state !== 'admitted'
    )
      try {
        await store.update({
          operationId,
          expectedRevision: current.record.revision,
          status: current.record.status,
          statusReason: reason,
          now: deps.now(),
        });
      } catch {}
    await store.enqueue(operationId, queueKey, deps.now());
    if (!pressured)
      await markAdmitted(await store.admitWithin(queueKey, deps.now()));
    const entry = await store.admission(operationId);
    if (entry?.state === 'admitted') await markAdmitted([operationId]);
    return {
      operation: (await store.get(operationId)) ?? operation,
      admission: entry?.state ?? 'waiting',
      replayed,
    };
  }

  function ownerFor(
    session: WebCoreSession,
    owner: string,
  ): {
    readonly account: CloudRunAccount;
    readonly runOwner: WorkspaceContext;
  } {
    const account = cloudRunAccountOf(session);
    const runOwner = runOwnerContext(owner);
    if (runOwner === null)
      throw refuse('invalid_argument', 'The run owner is not valid.');
    if (!decideRunOwnerMembership(runOwner, account).allow)
      throw refuse(
        'permission_denied',
        "You can't run workflows for this organization.",
        {
          code: 'core.pipeline.contextMismatch',
          details: { reason: 'access-removed' },
        },
      );
    return { account, runOwner };
  }

  async function eventFor(
    session: WebCoreSession,
    account: CloudRunAccount,
    request: CloudRunStartRequestParsed,
  ): Promise<CloudRunStartEvent | undefined> {
    if (request.task !== undefined)
      return { name: 'task_ready', taskText: request.task.text };
    if (request.plan === undefined) return undefined;
    try {
      return await resolveCloudRunPlan(
        deps.plans,
        session.principalId,
        request.plan,
        async (executionId) => {
          const run = await store.get(executionId);
          if (
            run === null ||
            run.record.kind !== WEB_CORE_PIPELINE_RUN_KIND ||
            !decideRunControl(run.record.owner, account).allow
          )
            return null;
          const start = CloudRunStartParamsSchema.safeParse(run.startParams);
          return {
            initiatorId: run.initiatorId,
            event: start.success ? start.data.event : undefined,
          };
        },
      );
    } catch (error) {
      if (error instanceof CloudRunPlanNotFoundError)
        throw refuse('not_found', 'This plan was not found.', {
          code: 'core.pipeline.planNotFound',
        });
      if (error instanceof CloudRunPlanEmptyError)
        throw refuse(
          'failed_precondition',
          "This plan is empty, so there's nothing to start from.",
          { code: 'core.pipeline.cloudRunRefused' },
        );
      throw refuse(
        'unavailable',
        "Couldn't read this plan. Try again in a moment.",
        { retry: { kind: 'same_idempotency_key', delayMs: 1000 } },
      );
    }
  }

  async function readDefinition(
    session: WebCoreSession,
    account: CloudRunAccount,
    request: { readonly definitionId: string; readonly owner: string },
  ): Promise<Awaited<ReturnType<CloudRunDefinitionGet>>> {
    const read = await deps.definitions(
      { definitionId: request.definitionId, scope: {}, owner: request.owner },
      { account, brandId: session.brandId },
    );
    const { definition } = read;
    if (
      session.auth.kind === 'cloud-schedule' &&
      (definition.source === 'shared' || definition.source === 'curated') &&
      definitionDeclaresWorkflowOnly({
        triggerTypes: definition.triggerTypes,
        document: definition.document,
        invalid: definition.diagnostics.some(
          (diagnostic) => diagnostic.severity === 'error',
        ),
      })
    )
      throw refuse(
        'failed_precondition',
        CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE,
        { code: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW },
      );
    const invalid = definition.diagnostics.find(
      (diagnostic) => diagnostic.severity === 'error',
    );
    if (invalid !== undefined)
      throw refuse('failed_precondition', invalid.message, {
        code: 'core.pipeline.definitionInvalid',
      });
    return read;
  }

  function portable(
    definition: PipelineDefinition,
    requested?: PipelineExecutionScope,
  ): {
    readonly pipeline: Pipeline;
    readonly source: CloudRunStartParams['source'];
  } {
    const pipeline = parsePipelineText(definition.document);
    const scope = requested ?? widestServedScope(pipeline);
    const refusals = preflightCloudRun(pipeline, { scope });
    if (refusals.length > 0)
      throw refuse(
        'failed_precondition',
        "Some steps in this workflow can't run in the cloud.",
        {
          code: 'core.pipeline.cloudRunRefused',
          details: refusalDetails(refusals),
        },
      );
    if (
      definition.source !== 'shared' &&
      definition.source !== 'curated' &&
      definition.source !== 'project' &&
      definition.source !== 'user'
    )
      throw refuse(
        'capability_unavailable',
        'Cloud runs can only use shared, curated and project workflows.',
        { code: 'core.pipeline.sourceUnavailable' },
      );
    return { pipeline, source: definition.source };
  }

  async function readProjectDefinition(
    session: WebCoreSession,
    request: CloudRunStartRequestParsed,
    location: CloudRunLocation | undefined,
    path: string,
  ): Promise<{
    readonly definition: PipelineDefinition;
    readonly packageDigest: null;
    readonly projectDefinition: CloudRunProjectDefinitionRef;
  }> {
    if (deps.projectDefinitions === undefined)
      throw refuse(
        'capability_unavailable',
        "Cloud runs can't use project workflows yet.",
        { code: 'core.pipeline.sourceUnavailable' },
      );
    const read = await deps.projectDefinitions(
      { userId: session.user.id },
      location,
      path,
    );
    const definition = projectRunDefinition(
      request.definitionId,
      read.document,
      request.owner,
      deps.now(),
    );
    const invalid = definition.diagnostics.find(
      (diagnostic) => diagnostic.severity === 'error',
    );
    if (invalid !== undefined)
      throw refuse('failed_precondition', invalid.message, {
        code: 'core.pipeline.definitionInvalid',
      });
    return { definition, packageDigest: null, projectDefinition: read.ref };
  }

  async function locationFor(
    session: WebCoreSession,
    request: Pick<
      CloudRunStartRequestParsed,
      'place' | 'checkout' | 'owner' | 'idempotencyKey'
    >,
  ): Promise<CloudRunLocation | undefined> {
    let head: CloudRunPinnedHead | undefined;
    let place = request.place;
    if (request.checkout !== undefined) {
      if (deps.checkouts === undefined || !servedLocations.has('worktree'))
        throw refuse(
          'capability_unavailable',
          "Cloud runs can't run in a worktree yet.",
          { code: 'core.pipeline.targetUnavailable' },
        );
      const resolved = await deps.checkouts(session, {
        owner: request.owner,
        checkout: request.checkout,
        idempotencyKey: request.idempotencyKey,
      });
      place = resolved.place;
      head = resolved.head;
    }
    if (place === undefined) return undefined;
    const unserved = (): WebCoreError =>
      refuse(
        'capability_unavailable',
        place.worktreeId === undefined
          ? "Cloud runs can't run in this project yet."
          : "Cloud runs can't run in a worktree yet.",
        { code: 'core.pipeline.targetUnavailable' },
      );
    const kinds: readonly CloudRunLocation['kind'][] =
      place.worktreeId === undefined ? ['project', 'cowork'] : ['worktree'];
    if (
      deps.locations === undefined ||
      !kinds.some((kind) => servedLocations.has(kind))
    )
      throw unserved();
    const location = await deps.locations(
      { userId: session.user.id, owner: request.owner },
      {
        projectId: place.projectId,
        ...(place.worktreeId === undefined
          ? {}
          : { worktreeId: place.worktreeId }),
      },
    );
    if (!servedLocations.has(location.kind)) throw unserved();
    return location.kind === 'worktree' && head !== undefined
      ? { ...location, head }
      : location;
  }

  function widestServedScope(pipeline: Pipeline): PipelineExecutionScope {
    const reachable = reachableExecutionContexts(
      normalizePipelineScopes(pipeline.scope, 'scope'),
    );
    return (
      (['worktree', 'directory'] as const).find(
        (scope) =>
          reachable.includes(scope) &&
          (scope === 'worktree'
            ? servedLocations.has('worktree')
            : servedLocations.has('project') || servedLocations.has('cowork')),
      ) ?? 'global'
    );
  }

  async function capabilitiesFor(
    session: WebCoreSession,
    runOwner: WorkspaceContext,
    pipeline: Pipeline,
  ): Promise<CloudRunStartParams['capabilities'] | null> {
    let resolution: CloudRunCapabilityResolution;
    try {
      resolution = await deps.capabilities(
        {
          principalId: session.principalId,
          brandId: session.brandId,
          runOwner,
        },
        pipeline,
      );
    } catch (error) {
      log.warn('cloud_run_capabilities_unavailable', {
        error,
      });
      throw refuse(
        'unavailable',
        "Couldn't prepare this workflow's plugin collections. Try again in a moment.",
        { retry: { kind: 'same_request', delayMs: 1_000 } },
      );
    }
    if (!resolution.ok)
      throw refuse(
        'failed_precondition',
        "Some steps in this workflow can't run in the cloud.",
        {
          code: 'core.pipeline.cloudRunRefused',
          details: refusalDetails(resolution.refusals),
        },
      );
    const capabilities = resolution.capabilities;
    if (capabilities !== null && !deps.capabilityDelivery) {
      const refusals: CloudRunRefusal[] = [];
      if (Object.keys(capabilities.collections).length > 0)
        refusals.push({
          reason: 'plugin_collections',
          parityId: 'CP-19',
          message:
            "Plugin collections can't run in the cloud yet. Run the workflow on This computer.",
        });
      if (Object.keys(capabilities.modelAliases).length > 0)
        refusals.push({
          reason: 'model_alias',
          parityId: 'CP-19',
          message:
            "Model aliases can't run in the cloud yet. Run the workflow on This computer.",
        });
      throw refuse(
        'failed_precondition',
        "Some steps in this workflow can't run in the cloud.",
        {
          code: 'core.pipeline.cloudRunRefused',
          details: refusalDetails(refusals),
        },
      );
    }
    return capabilities;
  }

  async function modelsUnavailableOnFailure<T>(
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof WebCoreError) throw error;
      throw refuse(
        'unavailable',
        "Couldn't check the cloud models for this workflow. Try again in a moment.",
        { retry: { kind: 'same_request', delayMs: 1_000 } },
      );
    }
  }

  async function childModelsFor(
    userId: WebCoreSession['user']['id'],
    runOwner: WorkspaceContext,
    pipeline: Pipeline,
    choices: readonly CloudModelChoice[],
  ): Promise<{
    readonly pipeline: Pipeline;
    readonly applied: NonNullable<CloudRunStartParams['modelChoices']>;
  }> {
    if (!hasCloudModelSteps(pipeline)) return { pipeline, applied: [] };
    const { context } = await modelsUnavailableOnFailure(() =>
      deps.models(userId, runOwner),
    );
    const outcome = applyChildCloudModelChoices(pipeline, context, choices);
    if (!outcome.ok)
      throw refuse('failed_precondition', CHILD_MODELS_UNCONFIRMED, {
        code: CLOUD_MODEL_UNCONFIRMED_CODE,
      });
    return {
      pipeline: outcome.pipeline,
      applied: outcome.applied.map((choice) => ({ ...choice })),
    };
  }

  interface ModelCheck {
    readonly key: CloudModelChoiceKey;
    readonly items: readonly CloudModelPreflightItem[];
    readonly definitionHash: string;
    readonly policyFingerprint: string;
    readonly saved: CloudModelSavedState;
    readonly current: readonly CloudModelChoice[] | null;
  }

  async function checkModels(
    session: WebCoreSession,
    runOwner: WorkspaceContext,
    request: {
      readonly definitionId: string;
      readonly scheduleId?: string | undefined;
    },
    pipeline: Pipeline,
    document: string,
  ): Promise<ModelCheck> {
    const definitionHash = sha256(document);
    const key: CloudModelChoiceKey = {
      userId: session.user.id,
      owner: serializeWorkspaceContext(runOwner),
      definitionId: request.definitionId,
      scheduleKey: request.scheduleId ?? '',
    };
    if (!hasCloudModelSteps(pipeline) && !startsChildWorkflows(pipeline))
      return {
        key,
        items: [],
        definitionHash,
        policyFingerprint: sha256(''),
        saved: 'none',
        current: null,
      };
    const { context, policyFingerprint } = await modelsUnavailableOnFailure(
      () => deps.models(session.user.id, runOwner),
    );
    let items: CloudModelPreflightItem[];
    try {
      items = findCloudRunModelItems(pipeline, context, CHILD_WORKFLOWS);
    } catch (error) {
      if (!(error instanceof CloudChildWorkflowsTooLarge)) throw error;
      throw refuse('failed_precondition', error.message, {
        code: 'core.pipeline.cloudRunRefused',
      });
    }
    if (items.length > CLOUD_MODEL_PREFLIGHT_ITEMS_MAX)
      throw refuse(
        'failed_precondition',
        'This workflow has too many agent steps to check for a cloud run.',
        { code: 'core.pipeline.cloudRunRefused' },
      );
    const found: SavedCloudModelChoices | null =
      items.length === 0
        ? null
        : await modelsUnavailableOnFailure(() => deps.modelChoices.find(key));
    const current =
      found !== null &&
      found.definitionHash === definitionHash &&
      found.policyFingerprint === policyFingerprint &&
      applyCloudRunModelChoices(pipeline, items, found.choices).ok
        ? found.choices
        : null;
    return {
      key,
      items,
      definitionHash,
      policyFingerprint,
      saved: found === null ? 'none' : current === null ? 'stale' : 'current',
      current,
    };
  }

  function preflightResult(
    request: {
      readonly definitionId: string;
      readonly scheduleId?: string | undefined;
    },
    check: ModelCheck,
  ): CloudModelPreflightResult {
    return {
      definitionId: request.definitionId,
      scheduleId: request.scheduleId ?? null,
      definitionHash: check.definitionHash,
      policyFingerprint: check.policyFingerprint,
      items: [...check.items],
      saved: check.saved,
    };
  }

  function unconfirmed(check: ModelCheck): WebCoreError {
    return refuse(
      'failed_precondition',
      check.saved === 'stale'
        ? 'This workflow or its model policy changed since you chose cloud models. Choose them again.'
        : 'Choose cloud models for the steps that need them before this workflow runs in the cloud.',
      {
        code: CLOUD_MODEL_UNCONFIRMED_CODE,
        details: {
          definitionHash: check.definitionHash,
          policyFingerprint: check.policyFingerprint,
          saved: check.saved,
          ...(check.items.length > REFUSALS_LISTED_MAX
            ? { unlisted: check.items.length - REFUSALS_LISTED_MAX }
            : {}),
          items: check.items.slice(0, REFUSALS_LISTED_MAX).map((item) => ({
            itemKey: item.itemKey,
            reason: item.reason,
            parityId: item.parityId,
            jobId: item.jobId,
            stepIndex: item.stepIndex,
            uses: item.uses.slice(0, USES_LISTED_MAX_LENGTH),
          })),
        },
      },
    );
  }

  function withConfirmedModels(
    check: ModelCheck,
    confirmed: CloudRunStartRequestParsed['modelChoices'],
    pipeline: Pipeline,
    document: string,
  ): {
    readonly document: string;
    readonly applied: NonNullable<CloudRunStartParams['modelChoices']>;
  } {
    if (
      confirmed !== undefined &&
      (confirmed.definitionHash !== check.definitionHash ||
        confirmed.policyFingerprint !== check.policyFingerprint)
    )
      throw unconfirmed({ ...check, saved: 'stale' });
    const choices = confirmed?.choices ?? check.current;
    if (check.items.length === 0 && (choices?.length ?? 0) === 0)
      return { document, applied: [] };
    const outcome =
      choices === null
        ? null
        : applyCloudRunModelChoices(pipeline, check.items, choices);
    if (outcome === null || !outcome.ok) throw unconfirmed(check);
    return {
      document: serializePipelineDocument(outcome.pipeline),
      applied: outcome.applied.map((choice) => ({ ...choice })),
    };
  }

  async function authorizeReplay(
    session: WebCoreSession,
    { operationId }: { readonly operationId: string },
  ): Promise<CloudRunReplayAuthorization> {
    if (!(await deps.enabled(session))) throw UNAVAILABLE();
    if (await stopped(session)) throw STOPPED();
    const operation = await store.get(operationId);
    if (
      operation === null ||
      operation.record.kind !== WEB_CORE_PIPELINE_RUN_KIND
    )
      throw refuse('not_found', 'This run was not found.');
    const account = cloudRunAccountOf(session);
    if (!decideRunControl(operation.record.owner, account).allow)
      throw refuse('permission_denied', "You can't control this run.", {
        code: 'core.pipeline.contextMismatch',
        details: { reason: 'access-removed' },
      });
    const start = CloudRunStartParamsSchema.safeParse(operation.startParams);
    if (!start.success)
      throw refuse('failed_precondition', "This run can't be replayed.");
    const checked =
      start.data.child === undefined
        ? start.data
        : CloudRunStartParamsSchema.safeParse(
            (await store.get(start.data.child.rootExecutionId))?.startParams,
          ).data;
    if (checked === undefined)
      throw refuse('failed_precondition', "This run can't be replayed.");
    if (checked.source !== 'project' && checked.source !== 'user') {
      try {
        await deps.definitions(
          {
            definitionId: checked.definitionId,
            scope: {},
            owner: checked.owner,
          },
          { account, brandId: session.brandId },
        );
      } catch (error) {
        if (
          error instanceof WebCoreError &&
          error.payload.kind === 'unavailable'
        )
          throw refuse(
            'unavailable',
            "Couldn't check access to what this run uses. Try again in a moment.",
            {
              code: error.payload.code,
              retry: error.payload.retry,
              cause: error.cause,
            },
          );
        throw error;
      }
    }
    const pin = WorkerPipelineDefinitionPinSchema.safeParse(
      operation.definition,
    );
    if (!pin.success)
      throw refuse('failed_precondition', "This run can't be replayed.");
    return { operation, start: start.data, pin: pin.data };
  }

  return {
    async preflightModels(session, raw) {
      if (!(await deps.enabled(session))) throw UNAVAILABLE();
      const parsed = CloudRunModelRequestSchema.safeParse(raw);
      if (!parsed.success)
        throw refuse('invalid_argument', 'The preflight request is not valid.');
      const request = parsed.data;
      const { account, runOwner } = ownerFor(session, request.owner);
      const { definition } = await readDefinition(session, account, request);
      const { pipeline } = portable(definition);
      return preflightResult(
        request,
        await checkModels(
          session,
          runOwner,
          request,
          pipeline,
          definition.document,
        ),
      );
    },

    async saveModelChoices(session, raw) {
      if (!(await deps.enabled(session))) throw UNAVAILABLE();
      const parsed = CloudRunModelSaveRequestSchema.safeParse(raw);
      if (!parsed.success)
        throw refuse('invalid_argument', 'The model choices are not valid.');
      const request = parsed.data;
      const { account, runOwner } = ownerFor(session, request.owner);
      const { definition } = await readDefinition(session, account, request);
      const { pipeline } = portable(definition);
      const check = await checkModels(
        session,
        runOwner,
        request,
        pipeline,
        definition.document,
      );
      if (
        check.definitionHash !== request.definitionHash ||
        check.policyFingerprint !== request.policyFingerprint
      )
        throw unconfirmed({ ...check, saved: 'stale' });
      if (!applyCloudRunModelChoices(pipeline, check.items, request.choices).ok)
        throw unconfirmed(check);
      await modelsUnavailableOnFailure(() =>
        deps.modelChoices.save(check.key, {
          definitionHash: check.definitionHash,
          policyFingerprint: check.policyFingerprint,
          choices: request.choices,
        }),
      );
      return preflightResult(request, {
        ...check,
        saved: check.items.length === 0 ? 'none' : 'current',
        current: request.choices,
      });
    },

    async start(session, raw) {
      if (!(await deps.enabled(session))) throw UNAVAILABLE();
      if (await stopped(session)) throw STOPPED();
      const parsed = CloudRunStartRequestSchema.safeParse(raw);
      if (!parsed.success)
        throw refuse('invalid_argument', 'The cloud run request is not valid.');
      const request = parsed.data;
      if (
        (request.eventName === 'plan_ready') !== (request.plan !== undefined) ||
        (request.eventName === 'task_ready') !== (request.task !== undefined)
      )
        throw refuse(
          'invalid_argument',
          'A plan_ready run needs a plan and a task_ready run a task; no other run takes either.',
        );
      const { account, runOwner } = ownerFor(session, request.owner);

      const receipt = {
        caller: session.principalId,
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        idempotencyKey: request.idempotencyKey,
      };
      const fingerprint = sha256(
        stableStringify({
          definitionId: request.definitionId,
          owner: request.owner,
          inputs: request.inputs,
          eventName: request.eventName ?? null,
          ...(request.plan === undefined ? {} : { plan: request.plan }),
          ...(request.task === undefined ? {} : { task: request.task }),
          origin: request.origin,
          ...(request.scheduleId === undefined
            ? {}
            : { scheduleId: request.scheduleId }),
          ...(request.modelChoices === undefined
            ? {}
            : { modelChoices: request.modelChoices }),
          ...(request.agent === undefined ? {} : { agent: request.agent }),
          ...(request.callerChat === undefined
            ? {}
            : { callerChat: request.callerChat }),
          ...(request.place === undefined ? {} : { place: request.place }),
          ...(request.checkout === undefined
            ? {}
            : { checkout: request.checkout }),
        }),
      );
      const recorded = await store.findByReceipt(receipt);
      if (recorded !== null) {
        if (recorded.fingerprint !== fingerprint)
          throw refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE);
        return answer(recorded.operation, true);
      }
      if (
        session.auth.kind === 'cloud-schedule' &&
        deps.scheduleFiringOpen !== undefined &&
        !(await deps.scheduleFiringOpen(session.auth.firingId))
      )
        throw refuse(
          'failed_precondition',
          "This schedule's slot was already settled.",
          { code: 'core.pipeline.cloudRunRefused' },
        );

      const projectPath = projectDefinitionPath(request.definitionId);
      if (
        projectPath === null &&
        request.definitionId.startsWith(PROJECT_DEFINITION_PREFIX)
      )
        throw refuse(
          'invalid_argument',
          "This project workflow's id doesn't name a workflow file.",
        );
      const location = await locationFor(session, request);
      const { definition, packageDigest, projectDefinition } =
        projectPath === null
          ? {
              ...(await readDefinition(session, account, request)),
              projectDefinition: undefined,
            }
          : await readProjectDefinition(
              session,
              request,
              location,
              projectPath,
            );
      const requestedEvent =
        session.auth.kind === 'agent-connection'
          ? (request.eventName ?? 'dispatch')
          : request.eventName;
      const eventName = eventNameFor(definition, requestedEvent);
      if (eventName === null)
        throw refuse(
          'failed_precondition',
          EVENT_REFUSALS[requestedEvent ?? 'dispatch'],
          { code: 'core.pipeline.cloudRunRefused' },
        );
      const runScope = cloudRunScopeOf(location);
      const { pipeline, source } = portable(definition, runScope);

      const event = await eventFor(session, account, request);

      const check = await checkModels(
        session,
        runOwner,
        request,
        pipeline,
        definition.document,
      );
      const { document, applied } = withConfirmedModels(
        check,
        request.modelChoices,
        pipeline,
        definition.document,
      );
      if (document.length > PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH)
        throw refuse(
          'failed_precondition',
          'This workflow is too large to run in the cloud.',
          { code: 'core.pipeline.cloudRunRefused' },
        );
      const capabilities = await capabilitiesFor(
        session,
        runOwner,
        applied.length === 0 ? pipeline : parsePipelineText(document),
      );
      const operationOwner = operationOwnerOf(runOwner, account);
      const start: CloudRunStartParams = {
        version: 1,
        definitionId: request.definitionId,
        source,
        owner: request.owner,
        eventName,
        ...(event === undefined ? {} : { event }),
        inputs: request.inputs,
        runScope,
        ...(location === undefined ? {} : { location }),
        document,
        ...(request.scheduleId === undefined
          ? {}
          : { scheduleId: request.scheduleId }),
        ...(projectDefinition === undefined ? {} : { projectDefinition }),
        ...(applied.length === 0
          ? {}
          : {
              modelChoices: applied,
              definitionContentHash: check.definitionHash,
            }),
        sandbox: resolvePipelineSandboxSize({
          scope: runScope,
          hint: pipeline.sandbox,
          limits: (await deps.sandboxLimits?.(operationOwner)) ?? null,
        }),
        ...(request.agent === undefined ? {} : { agentOrigin: request.agent }),
        ...(request.callerChat === undefined
          ? {}
          : { callerChat: request.callerChat }),
        ...(capabilities === null ? {} : { capabilities }),
      };
      if (
        Buffer.byteLength(JSON.stringify(start), 'utf8') >
        WEB_CORE_START_PARAMS_MAX_BYTES
      )
        throw refuse('invalid_argument', 'The run inputs are too large.');
      if (!CloudRunStartParamsSchema.safeParse(start).success)
        throw refuse('invalid_argument', 'The cloud run request is not valid.');
      const { operation, created } = await store.create({
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        status: 'queued',
        scope: {},
        owner: operationOwner,
        origin: request.origin,
        initiatorId: session.principalId,
        receipt: { ...receipt, fingerprint },
        definition: WorkerPipelineDefinitionPinSchema.parse({
          contentHash: sha256(document),
          packageDigest,
        }),
        startParams: start,
        now: deps.now(),
        ...(session.auth.kind === 'cloud-schedule' &&
        deps.scheduleFiringGuard !== undefined
          ? { guard: deps.scheduleFiringGuard(session.auth.firingId) }
          : {}),
      });
      if (request.modelChoices !== undefined && check.items.length > 0)
        await deps.modelChoices
          .save(check.key, {
            definitionHash: check.definitionHash,
            policyFingerprint: check.policyFingerprint,
            choices: request.modelChoices.choices,
          })
          .catch((error: unknown) =>
            log.warn('cloud_model_choices_save_failed', {
              operationId: operation.record.operationId,
              error,
            }),
          );
      if (!created) return answer(operation, true);
      return admit(operation, false);
    },

    async startChild(session, request) {
      if (!(await deps.enabled(session))) throw UNAVAILABLE();
      if (await stopped(session)) throw STOPPED();
      const rootStart = CloudRunStartParamsSchema.safeParse(
        request.root.startParams,
      );
      if (!rootStart.success)
        throw refuse('failed_precondition', "The run's start can't be read.");
      const { account, runOwner } = ownerFor(session, rootStart.data.owner);
      const receipt = {
        caller: session.principalId,
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        idempotencyKey: `child:${request.childExecutionId}`,
      };
      const fingerprint = sha256(
        stableStringify({
          parent: request.parentOperationId,
          pipelineId: request.pipelineId,
          document: request.document,
          inputs: request.inputs,
          target: request.target,
          kind: request.kind,
          ...(request.modelChoices === undefined
            ? {}
            : { modelChoices: request.modelChoices }),
          ...(request.isolatedJob === undefined
            ? {}
            : { isolatedJob: request.isolatedJob }),
        }),
      );
      const recorded = await store.findByReceipt(receipt);
      if (recorded !== null) {
        if (recorded.fingerprint !== fingerprint)
          throw refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE);
        return answer(recorded.operation, true);
      }
      if (!(await withinChildChain(request.parentOperationId)))
        throw refuse(
          'failed_precondition',
          'This child workflow is nested too deeply.',
          { code: 'core.pipeline.cloudRunRefused', retry: { kind: 'never' } },
        );
      if (
        (await store.liveDelegated(request.root.record.operationId)) >=
        CLOUD_RUN_DELEGATED_TREE_MAX
      )
        throw refuse(
          'resource_exhausted',
          `A run can have at most ${String(CLOUD_RUN_DELEGATED_TREE_MAX)} child workflows on other targets at once.`,
          { code: 'core.pipeline.cloudRunRefused' },
        );
      if ((request.kind === 'job') !== (request.isolatedJob !== undefined))
        throw refuse('invalid_argument', "The child workflow can't start.");
      if (
        request.isolatedJob !== undefined &&
        !servedLocations.has(request.isolatedJob.location.kind)
      )
        throw refuse(
          'capability_unavailable',
          "Cloud runs can't place a read-only job in a sandbox of its own here yet.",
          { code: 'core.pipeline.targetUnavailable' },
        );
      if (
        request.isolatedJob === undefined &&
        request.target.scope === 'directory'
      )
        throw refuse(
          'capability_unavailable',
          "Cloud runs can't start a child workflow in a folder of the run yet.",
          { code: 'core.pipeline.targetUnavailable' },
        );
      const location =
        request.isolatedJob !== undefined
          ? request.isolatedJob.location
          : await locationFor(session, {
              owner: rootStart.data.owner,
              idempotencyKey: receipt.idempotencyKey,
              ...(request.target.scope === 'worktree'
                ? {
                    place: {
                      projectId: request.target.workspaceId,
                      worktreeId: request.target.worktreeId,
                    },
                  }
                : {}),
            });
      const runScope = cloudRunScopeOf(location);
      let pipeline: Pipeline;
      try {
        pipeline = parsePipelineText(request.document);
      } catch {
        throw refuse('invalid_argument', "The child workflow can't be read.");
      }
      const refusals = preflightCloudRun(pipeline, { scope: runScope });
      if (refusals.length > 0)
        throw refuse(
          'failed_precondition',
          "Some steps in this child workflow can't run in the cloud.",
          {
            code: 'core.pipeline.cloudRunRefused',
            details: refusalDetails(refusals),
          },
        );
      const definitionId = `child:${request.pipelineId}`;
      const models = await childModelsFor(
        session.user.id,
        runOwner,
        pipeline,
        request.modelChoices ?? [],
      );
      const document =
        models.applied.length === 0
          ? request.document
          : serializePipelineDocument(models.pipeline);
      const childChoices = (request.modelChoices ?? []).filter((choice) =>
        choice.itemKey.includes(CLOUD_CHILD_ITEM_SEPARATOR),
      );
      const capabilities = await capabilitiesFor(
        session,
        runOwner,
        models.pipeline,
      );
      const operationOwner = operationOwnerOf(runOwner, account);
      const start: CloudRunStartParams = {
        version: 1,
        definitionId,
        source: rootStart.data.source,
        owner: rootStart.data.owner,
        eventName: request.isolatedJob?.eventName ?? childEventOf(pipeline),
        ...(request.isolatedJob?.event === undefined
          ? {}
          : { event: request.isolatedJob.event }),
        inputs: { ...request.inputs },
        runScope,
        ...(location === undefined ? {} : { location }),
        document,
        ...(models.applied.length === 0 && childChoices.length === 0
          ? {}
          : {
              modelChoices: [
                ...models.applied,
                ...childChoices.map((choice) => ({ ...choice, from: '' })),
              ],
              definitionContentHash: sha256(request.document),
            }),
        sandbox: resolvePipelineSandboxSize({
          scope: runScope,
          hint: pipeline.sandbox,
          limits: (await deps.sandboxLimits?.(operationOwner)) ?? null,
        }),
        ...(capabilities === null ? {} : { capabilities }),
        ...(rootStart.data.agentOrigin === undefined
          ? {}
          : { agentOrigin: rootStart.data.agentOrigin }),
        child: {
          parentExecutionId: request.parentOperationId,
          rootExecutionId: request.root.record.operationId,
          hostExecutionId: request.hostOperationId,
          placement: 'own_sandbox',
          kind: request.kind,
        },
        pipelineId: request.pipelineId,
        ...(request.isolatedJob === undefined
          ? {}
          : {
              isolatedJob: {
                prefix: request.isolatedJob.prefix,
                commit: request.isolatedJob.commit,
                request: request.isolatedJob.request,
                logicalJobId: request.isolatedJob.logicalJobId,
              },
            }),
      };
      if (!CloudRunStartParamsSchema.safeParse(start).success)
        throw refuse('invalid_argument', "The child workflow can't start.");
      const { operation, created } = await store.create({
        operationId: request.childExecutionId,
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        status: 'queued',
        scope: {},
        parentOperationId: request.parentOperationId,
        owner: operationOwner,
        origin: { kind: 'delegation', sourceId: request.parentOperationId },
        initiatorId: request.root.initiatorId,
        receipt: { ...receipt, fingerprint },
        definition: WorkerPipelineDefinitionPinSchema.parse({
          contentHash: sha256(document),
          packageDigest: null,
        }),
        startParams: start,
        now: deps.now(),
      });
      if (!created) return answer(operation, true);
      return admit(operation, false);
    },

    authorizeReplay,

    async resolveChildCapabilities(session, request) {
      if (!(await deps.enabled(session))) throw UNAVAILABLE();
      if (await stopped(session)) throw STOPPED();
      const { runOwner } = ownerFor(session, request.owner);
      let pipeline: Pipeline;
      try {
        pipeline = parsePipelineText(request.document);
      } catch {
        throw refuse('invalid_argument', "The child workflow can't be read.");
      }
      return (await capabilitiesFor(session, runOwner, pipeline)) ?? null;
    },

    async childModels(session, request) {
      if (!(await deps.enabled(session))) throw UNAVAILABLE();
      if (await stopped(session)) throw STOPPED();
      const { runOwner } = ownerFor(session, request.owner);
      let pipeline: Pipeline;
      try {
        pipeline = parsePipelineText(request.document);
      } catch {
        throw refuse('invalid_argument', "The child workflow can't be read.");
      }
      const models = await childModelsFor(
        session.user.id,
        runOwner,
        pipeline,
        request.choices,
      );
      if (models.applied.length === 0) return null;
      const document = JSON.stringify(models.pipeline);
      if (document.length > WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX)
        throw refuse(
          'failed_precondition',
          'This child workflow is too large to run in the cloud.',
          { code: 'core.pipeline.cloudRunRefused' },
        );
      return document;
    },

    async rerun(session, request) {
      if (
        request.newOperationId !== undefined &&
        !z.uuid().safeParse(request.newOperationId).success
      )
        throw refuse(
          'invalid_argument',
          'A cloud run is rerun under a UUID execution id.',
        );
      const receipt = {
        caller: session.principalId,
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        idempotencyKey: `rerun:${request.operationId}:${sha256(request.idempotencyKey)}`,
      };
      const fingerprint = sha256(
        stableStringify({
          rerunOf: request.operationId,
          newOperationId: request.newOperationId ?? null,
        }),
      );
      const recorded = await store.findByReceipt(receipt);
      if (recorded !== null) {
        if (recorded.fingerprint !== fingerprint)
          throw refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE);
        return answer(recorded.operation, true);
      }
      const {
        operation: source,
        start,
        pin,
      } = await authorizeReplay(session, {
        operationId: request.operationId,
      });
      if (start.child !== undefined)
        throw refuse(
          'failed_precondition',
          'This run was started by another run. Rerun the run that started it.',
          { retry: { kind: 'never' } },
        );
      const { operation, created } = await store.create({
        ...(request.newOperationId === undefined
          ? {}
          : { operationId: request.newOperationId }),
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        status: 'queued',
        scope: {},
        owner: source.record.owner,
        origin: { kind: 'client', sourceId: session.principalId },
        initiatorId: session.principalId,
        receipt: { ...receipt, fingerprint },
        definition: pin,
        startParams: {
          ...withoutPinnedHead(withoutAgentOrigin(start)),
          rerunSourceId: source.record.operationId,
        },
        now: deps.now(),
      });
      if (!created) return answer(operation, true);
      return admit(operation, false);
    },

    async readmitChild(operationId) {
      const operation = await store.get(operationId);
      if (operation === null || cloudRunChildStartOf(operation) === null)
        return;
      await answer(operation, true);
    },

    async release(operationId) {
      const operation = await store.get(operationId);
      if (operation === null) return [];
      await store.release(operationId, deps.now());
      return drain(queueKeyOf(operation));
    },

    admitWaiting: drain,
  };
}

export const WEB_CORE_CLOUD_RUN_STORE: CloudRunStore = {
  findByReceipt: findWebCoreOperationByReceipt,
  create: createWebCoreOperation,
  get: getWebCoreOperation,
  update: updateWebCoreOperation,
  enqueue: enqueueWebCoreAdmission,
  admitWithin: (queueKey, now) =>
    admitWebCoreAdmissionsWithin(
      queueKey,
      (tx) =>
        isCloudRunDelegatedQueueKey(queueKey)
          ? Promise.resolve(CLOUD_RUN_DELEGATED_CHILDREN_MAX)
          : cloudRunAccountCap(queueKey, tx),
      now,
    ),
  admission: getWebCoreAdmission,
  release: releaseWebCoreAdmission,
  liveDelegated: countLiveWebCoreDelegatedRuns,
};

export const webCoreCloudRunService: CloudRunService = createCloudRunService({
  store: WEB_CORE_CLOUD_RUN_STORE,
  definitions: withWorkflowSnapshots(
    createCloudRunDefinitionGet(PRISMA_CLOUD_RUN_DEFINITION_SOURCES),
    PRISMA_CLOUD_RUN_WORKFLOW_SNAPSHOTS,
  ),
  models: WEB_CORE_CLOUD_RUN_MODEL_SOURCE,
  modelChoices: PRISMA_CLOUD_MODEL_CHOICE_STORE,
  plans: PRISMA_CLOUD_RUN_PLAN_STORE,
  enabled: cloudPipelineRunsEnabled,
  stopped: cloudRunsStoppedForBrand,
  pressured: () => Promise.resolve(false),
  scheduleFiringGuard: (firingId) => async (tx) =>
    (await import('./cloud-schedule-store')).lockLaunchingFiring(tx, firingId),
  scheduleFiringOpen: async (firingId) =>
    (await import('./cloud-schedule-store')).cloudScheduleFiringLaunching(
      firingId,
    ),
  sandboxLimits: cloudRunOwnerSandboxLimits,
  capabilities: resolveCloudRunCapabilitiesFor,
  capabilityDelivery: true,
  locations: PRISMA_CLOUD_RUN_LOCATIONS,
  checkouts: async (session, request) =>
    (
      await import('@/lib/web-core/cloud-run-checkout')
    ).webCoreCloudRunCheckouts.resolve(session, request),
  projectDefinitions: PRISMA_CLOUD_RUN_PROJECT_DEFINITIONS,
  runLocations: new Set(['project', 'cowork', 'worktree']),
  now: () => new Date(),
});
