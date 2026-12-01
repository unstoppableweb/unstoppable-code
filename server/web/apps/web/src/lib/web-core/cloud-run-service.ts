// ---------------------------------------------------------------------------
// The cloud run service (CAN-6169, plan CP-18): admission and authorization
// for cloud pipeline runs, before any sandbox starts.
//
// A start is refused, or recorded as a `core.pipeline.run` operation and
// queued, in this order:
//
// 1. The `canopy-cloud-pipelines` flag, the predicate the gated run
//    operations serve behind (`cloud-pipeline-runs.ts`).
// 2. The idempotency key: a resend with the same key and request answers the
//    recorded run without reading anything again; the same key with another
//    request is refused.
// 3. The run owner: Personal, or an organization the caller belongs to now.
// 4. The definition, read through `core.pipeline.definition.get` for that
//    owner, which applies the desktop owner policy to its current owner.
// 5. The trigger event (`dispatch`, or `workflow` for a Workflows page run),
//    and for `plan_ready` and `task_ready` the plan or task the run starts
//    from (CAN-6327, `cloud-run-plans.ts`): a cloud plan the caller may
//    edit, a plan's text, or the plan of an earlier run the caller may
//    control. Its text is pinned with the run.
// 6. Preflight (`@canopy/pipeline-interop/cloud-preflight`): every step the
//    parity matrix or the pipeline host refuses, each with a typed reason.
//    Then the model steps (CAN-6174, CP-26): each step whose model a cloud
//    run can't use as written (R1 to R3, or blocked by the run owner's model
//    policy) runs only with a cloud model the user confirmed, in the request
//    or saved for this workflow or schedule (`cloud-run-models.ts`). Without
//    one for every such step the start is refused; nothing is substituted
//    silently, and the local definition is never edited.
// 7. The pin: the content hash of the document the run executes (with any
//    confirmed replacements) and the package digest go on the operation row,
//    and that document and the inputs into its start parameters, so every
//    incarnation and replay runs the same snapshot.
// 8. Admission: each account (a person or an organization) holds at most
//    `WEB_CORE_CLOUD_RUN_ACCOUNT_CAP` admitted runs, or the cap an
//    administrator set for it (CAN-6377). A start past the cap
//    waits in the durable queue (CAN-962) instead of being refused, and so
//    does every start while the platform reports pressure, as
//    `ExecutionAccounting.admit` refuses at its limit and under critical
//    memory. A run frees its slot when it ends and the oldest waiting run of
//    its account is admitted.
//
// Replay (resume, retry, rerun) reads the definition again for the run's
// owner, as desktop's replay fence does (CAN-3568): a shared definition whose
// owner moved to another organization blocks the replay, a lookup that could
// not complete leaves the run untouched and retryable, and an allowed replay
// still runs the pinned snapshot, never the current definition.
//
// The supervisor (CP-19) provisions admitted runs; the wire operations that
// start and control runs, and their clients, are CP-21's.
// ---------------------------------------------------------------------------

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

/** Why a queued run is waiting, as `ExecutionAdmissionRefusal` names it. */
export const CLOUD_RUN_WAITING_REASONS = {
  limit: 'admission_limit',
  pressure: 'admission_pressure',
} as const;

const id = z.string().min(1).max(512);

/** What a cloud run start asks for. */
export const CloudRunStartRequestSchema = z
  .strictObject({
    definitionId: id,
    /** `personal` or `org:<uuid>`: who the run belongs to. */
    owner: z.string().max(64),
    /** The portable start's inputs (CAN-6161). */
    inputs: WorkerPipelineLaunchInputsSchema.default({}),
    /**
     * The trigger that starts it: `dispatch` for a manual run, `workflow` for
     * one from the Workflows page or its schedules, `plan_ready` or
     * `task_ready` for a run that starts from a plan or a task. Omitted picks
     * `workflow` for a definition that declares only that trigger, `dispatch`
     * otherwise.
     */
    eventName: z.enum(CLOUD_PIPELINE_RUN_EVENTS).optional(),
    /** A `plan_ready` run's plan (CAN-6327). */
    plan: CloudPipelineRunPlanSchema.optional(),
    /** A `task_ready` run's task (CAN-6327). */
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
    /**
     * The workflow schedule that starts it, whose saved model choices apply
     * instead of the workflow's (CP-46, CP-47).
     */
    scheduleId: id.optional(),
    /**
     * Cloud models the user just confirmed for the model steps preflight
     * listed, with the definition hash and policy fingerprint of the preflight
     * they were shown. Saved for the workflow or schedule once the run is
     * recorded.
     */
    modelChoices: z
      .strictObject({
        definitionHash: z.string().length(64),
        policyFingerprint: z.string().length(64),
        choices: CloudModelChoicesSchema,
      })
      .optional(),
    origin: OperationOriginSchema,
    /**
     * The agent chat that started the run, from a trusted in-process caller
     * (`startWebCoreCloudRun`); the wire start never supplies it.
     */
    agent: CloudRunAgentChatSchema.optional(),
    /**
     * The chat a wire caller says started the run, on its own host
     * (CAN-6391): reported as the run's agent initiator, never its agent
     * origin.
     */
    callerChat: CloudRunAgentChatSchema.optional(),
    /**
     * Where the run executes (CAN-6672): a cloud project's folder, or one of
     * its worktrees. Omitted for a global run.
     */
    place: z
      .strictObject({ projectId: id, worktreeId: id.optional() })
      .optional(),
    /**
     * A pushed branch to run at (CAN-6869), in place of `place`: resolved to
     * the run owner's cloud worktree on it only after the key's receipt is
     * read, so a resend answers its recorded run however the branch moved.
     */
    checkout: CloudPipelineRunCheckoutSchema.optional(),
    idempotencyKey: id,
  })
  .refine(
    (request) => request.place === undefined || request.checkout === undefined,
    'A start names a place or a pushed branch, not both.',
  );
export type CloudRunStartRequest = z.input<typeof CloudRunStartRequestSchema>;
type CloudRunStartRequestParsed = z.output<typeof CloudRunStartRequestSchema>;

/** What a cloud model preflight or a save names (`core.pipeline.cloudModels.*`). */
export const CloudRunModelRequestSchema = CloudModelPreflightParamsSchema;
export type CloudRunModelRequest = z.input<typeof CloudRunModelRequestSchema>;

/** Choices the user confirmed, for the preflight they were shown. */
export const CloudRunModelSaveRequestSchema = CloudModelSaveParamsSchema;
export type CloudRunModelSaveRequest = z.input<
  typeof CloudRunModelSaveRequestSchema
>;

/**
 * Where a `job` child's variant is kept (CAN-6892): its parent incarnation's
 * prefix in the run's storage, the commit, and the request's digest.
 */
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
  /** The variant's job in the workflow, the one its runner runs. */
  logicalJobId: id,
});

/** The start a run was admitted with: what every incarnation runs. */
export const CloudRunStartParamsSchema = z
  .strictObject({
    version: z.literal(1),
    definitionId: id,
    /** `user` is a schedule's pinned workflow snapshot (CAN-6914). */
    source: z.enum(['shared', 'curated', 'project', 'user']),
    owner: z.string().max(64),
    eventName: z.enum(CLOUD_PIPELINE_RUN_EVENTS),
    /** A plan or task run's pinned plan or task (CAN-6327): its portable start's `event`. */
    event: WorkerPipelineLaunchEventSchema.optional(),
    inputs: z.record(z.string(), z.string()),
    /** Where the run executes (CAN-6672): `global`, or `location`'s scope. */
    runScope: z.enum(['global', 'directory', 'worktree']),
    /** A directory or worktree run's place, pinned with the run. */
    location: CloudRunLocationSchema.optional(),
    /** The pinned definition snapshot, with any confirmed model replacements. */
    document: z.string(),
    scheduleId: id.optional(),
    /** The replacements the user confirmed, by step (CAN-6174). */
    modelChoices: z
      .array(
        z.strictObject({
          itemKey: z.string(),
          modelId: z.string(),
          from: z.string(),
        }),
      )
      .optional(),
    /** SHA-256 of the definition as read, before the replacements. */
    definitionContentHash: z.string().optional(),
    /** The run this one reran from its pinned snapshot (CAN-6214). */
    rerunSourceId: id.optional(),
    /**
     * Where a project workflow's pinned document was read (CAN-6672): the
     * repository, the commit and the file.
     */
    projectDefinition: z
      .strictObject({
        repository: z.string().min(3).max(201),
        commitSha: z.string().regex(/^[0-9a-f]{40}$/),
        path: z.string().min(1).max(512),
      })
      .optional(),
    /**
     * The sandbox the run gets (CAN-6325), for the supervisor to provision:
     * the scope's default, raised by the organization's default or the
     * workflow's `sandbox.vcpus`, capped by the organization's maximum. Older
     * runs recorded none and take the scope's default.
     */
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
    /**
     * The agent chat that started the run (CAN-6339): its initiator, and the
     * agent whose rules its host steps follow (`agent_origin`, D11).
     */
    agentOrigin: CloudRunAgentChatSchema.optional(),
    /**
     * The chat on the calling host that started the run (CAN-6391), as the
     * wire start named it: the run's initiator only, never its agent origin.
     */
    callerChat: CloudRunAgentChatSchema.optional(),
    /**
     * The run's plugin collections and model aliases, resolved before it
     * started (CAN-6439): each collection's bundle digest and the snapshot its
     * steps resolve, and each inline alias's base model. The run supervisor
     * (CP-19) delivers the bundles to every incarnation and sends the rest in
     * the portable start (`cloudRunCapabilityLaunch`).
     */
    capabilities: CloudRunCapabilitiesSchema.optional(),
    /**
     * A child run placed in a sandbox of its own (CAN-6868 part 3): the run
     * that started it, its root, the run whose host raised it, and what it
     * is. Its start is a whole run start, and also reads as its
     * `CloudRunChildStart`.
     */
    child: z
      .strictObject({
        parentExecutionId: id,
        rootExecutionId: id,
        hostExecutionId: id,
        placement: z.literal('own_sandbox'),
        kind: z.enum(CLOUD_RUN_CHILD_KINDS),
      })
      .optional(),
    /** A child run's workflow id, as its parent's step named it. */
    pipelineId: id.optional(),
    /**
     * A `job` child's variant (CAN-6892): where its parent keeps its
     * request and takes its outcome, and the commit it is cut from. Its
     * runner runs that request instead of its document's job.
     */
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

/**
 * What a run's start adds to its portable start (CAN-6327): its pinned plan
 * or task as the launch `event`, owner-bound so the run's plan writes return
 * through `owner.plan.*` (`cloudRunPlanAnswers`). Nothing for any other run.
 * The run supervisor (CP-19) builds the rest of the portable start.
 */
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
  /** The idempotency key was seen before; the recorded run is answered. */
  readonly replayed: boolean;
}

export type CloudRunReplayControl = 'resume' | 'retry' | 'rerun';

export interface CloudRunReplayAuthorization {
  readonly operation: WebCoreOperationView;
  /** What the replay runs: the pinned snapshot, never the current definition. */
  readonly start: CloudRunStartParams;
  /** The portable start's definition pin (CAN-6161). */
  readonly pin: CloudRunDefinitionPin;
}

export type CloudRunDefinitionPin = z.output<
  typeof WorkerPipelineDefinitionPinSchema
>;

/** A delegated child the run service starts (`startChild`). */
export interface CloudRunChildStartRequest {
  /** The run at the root of the child's tree, as recorded. */
  readonly root: WebCoreOperationView;
  /** The execution whose step started the child: the root, or a child. */
  readonly parentOperationId: string;
  /**
   * The run whose host raised the request: the root, or a delegated run.
   * Its delegated children share a pool of their own.
   */
  readonly hostOperationId: string;
  readonly childExecutionId: string;
  readonly pipelineId: string;
  /** The child's definition as its parent's step resolved it, as JSON. */
  readonly document: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly target: WorkerPipelineChildTarget;
  readonly kind: (typeof CLOUD_RUN_CHILD_KINDS)[number];
  /**
   * The cloud models the run's person chose for this child and its own
   * children when the run started (CAN-7044), keys relative to the child:
   * its model steps run them, and its children's are kept in its start.
   */
  readonly modelChoices?: readonly CloudModelChoice[];
  /**
   * A `job` child's variant (CAN-6892) and the place it is cut from, which
   * its parent's answer pinned to the variant's commit: it runs there, not
   * at `target`. Required for a `job` child, and only for one.
   */
  readonly isolatedJob?: z.output<typeof CloudRunIsolatedJobStartSchema> & {
    readonly location: CloudRunLocation;
    /** Its parent's event, which it starts on as its parent did. */
    readonly eventName: CloudRunStartParams['eventName'];
    readonly event?: CloudRunStartParams['event'];
  };
}

/** How many delegated children of one run's host may run at once. */
export const CLOUD_RUN_DELEGATED_CHILDREN_MAX = 8;

/**
 * How many delegated child runs one run's tree may hold before it ends,
 * however they nest: a start beyond it is refused, never queued, so no run
 * waits on a child that can't start. Starts that race may pass it by the
 * few that check at once.
 */
export const CLOUD_RUN_DELEGATED_TREE_MAX = 16;

/**
 * The admission pool the delegated children a run's host starts take,
 * apart from the account's. Each run has its own, so a delegated run that
 * waits on its own children never holds a slot of theirs.
 */
export function cloudRunDelegatedQueueKey(hostOperationId: string): string {
  return `${DELEGATED_QUEUE_PREFIX}${hostOperationId.toLowerCase()}`;
}

const DELEGATED_QUEUE_PREFIX = 'delegated:';

/** Whether an admission pool is a run's delegated children's. */
export function isCloudRunDelegatedQueueKey(queueKey: string): boolean {
  return queueKey.startsWith(DELEGATED_QUEUE_PREFIX);
}

/** The records the service reads and writes; `run-records.ts` in production. */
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
  /**
   * Admits the oldest waiting runs of a pool while it holds fewer than the
   * account's cap: the default, or an administrator's override (CAN-6377),
   * read under the pool's admission lock, which a cap change takes too, so
   * no admission uses a cap a committed change replaced.
   */
  admitWithin(queueKey: string, now: Date): Promise<string[]>;
  admission(operationId: string): Promise<WebCoreAdmissionEntry | null>;
  release(operationId: string, now: Date): Promise<boolean>;
  /** How many delegated child runs of a run's tree have not ended (CAN-6868). */
  liveDelegated(rootOperationId: string): Promise<number>;
}

export interface CloudRunServiceDeps {
  readonly store: CloudRunStore;
  readonly definitions: CloudRunDefinitionGet;
  /** The cloud catalog and the run owner's model policy. */
  readonly models: CloudRunModelSource;
  readonly modelChoices: CloudModelChoiceStore;
  /** The cloud plans a plan or task run starts from and revises (CAN-6327). */
  readonly plans: CloudRunPlanStore;
  readonly enabled: (session: WebCoreSession) => Promise<boolean>;
  /**
   * Whether an administrator stopped new cloud runs for the session's brand
   * (CAN-6377). Starts and replays are refused while it is on; runs already
   * recorded keep running, and reads and cancels still serve.
   */
  readonly stopped?: (brandId: string) => Promise<boolean>;
  /**
   * Whether a schedule firing is still launching, so its start may record a
   * run (CAN-5782); absent, nothing is checked.
   */
  readonly scheduleFiringOpen?: (firingId: string) => Promise<boolean>;
  /**
   * The run insert's guard for a schedule's start: it holds the firing's row
   * lock and refuses a firing no longer launching, so the insert and an
   * unapproved skip are serialized (CAN-5782).
   */
  readonly scheduleFiringGuard?: (
    firingId: string,
  ) => NonNullable<WebCoreOperationCreate['guard']>;
  /** Whether the platform refuses new admissions now; waiting runs stay queued. */
  readonly pressured: () => Promise<boolean>;
  /** The run owner's sandbox limits (CAN-6325); none when absent or null. */
  readonly sandboxLimits?: (
    owner: OperationOwner,
  ) => Promise<PipelineSandboxLimits | null>;
  /**
   * Resolves the run's plugin collections and model aliases for its run
   * owner (CAN-6439): what the start records, or why it is refused.
   */
  readonly capabilities: (
    caller: CloudRunCapabilityCaller,
    pipeline: Pipeline,
  ) => Promise<CloudRunCapabilityResolution>;
  /**
   * Whether a run's recorded capabilities reach its runner: the run
   * supervisor (CP-19) delivers the bundles and sends the snapshots and
   * alias resolutions in each start. Until it does, a start that records
   * any is refused, as preflight refused them before CAN-6439, so no run
   * starts without what it declares.
   */
  readonly capabilityDelivery: boolean;
  /** Resolves a start's project or worktree (CAN-6672). */
  readonly locations?: CloudRunLocationResolver;
  /**
   * Resolves a start's pushed branch to the run owner's cloud worktree on
   * it (CAN-6869); without it, such a start is refused.
   */
  readonly checkouts?: CloudRunCheckoutResolver;
  /**
   * Reads a project workflow from the checkout a folder or worktree run
   * starts from (CAN-6672); without it, project workflows are refused.
   */
  readonly projectDefinitions?: CloudRunProjectDefinitionRead;
  /**
   * The places besides global ones the run supervisor provisions: a
   * repository project's folder, a Cowork project's, a worktree. A start in
   * any other is refused before anything is recorded, so no run waits for a
   * sandbox the supervisor can't give it.
   */
  readonly runLocations?: ReadonlySet<CloudRunLocation['kind']>;
  readonly now: () => Date;
}

/** A start without the chat that started it: a rerun is the person's. */
function withoutAgentOrigin(start: CloudRunStartParams): CloudRunStartParams {
  const rest = { ...start };
  delete rest.agentOrigin;
  delete rest.callerChat;
  return rest;
}

/**
 * A rerun of a local worktree's run (CAN-6869) runs where the worktree is
 * now: the source run's own commits moved it past the head it was pushed
 * at, which it can never go back to.
 */
function withoutPinnedHead(start: CloudRunStartParams): CloudRunStartParams {
  if (start.location?.kind !== 'worktree' || start.location.head === undefined)
    return start;
  const location = { ...start.location };
  delete location.head;
  return { ...start, location };
}

const UNAVAILABLE = (): WebCoreError =>
  refuse('capability_unavailable', "Cloud runs aren't available.");

/** The refusal while an administrator stopped new cloud runs (CAN-6377). */
export { CLOUD_RUNS_STOPPED_CODE };
const STOPPED = (): WebCoreError =>
  refuse('capability_unavailable', 'New cloud runs are paused right now.', {
    code: CLOUD_RUNS_STOPPED_CODE,
  });

/** The account facts the owner policy reads, from a web core session. */
export function cloudRunAccountOf(session: WebCoreSession): CloudRunAccount {
  return {
    principalId: session.principalId,
    userExternalId: session.user.externalId,
    organizationExternalIds: session.user.organizationExternalIds,
    organizationTeamExternalIds: session.user.organizationTeamExternalIds,
    personalOrganizationExternalId: session.user.personalOrganizationExternalId,
  };
}

/**
 * The child workflows a start check reads before the run (CAN-7044): a
 * step's inline YAML, or a bundled workflow, which the runner stages too.
 */
const CHILD_WORKFLOWS = cloudChildWorkflowResolver(BUNDLED_CLOUD_WORKFLOWS);

/** Whether a workflow starts a child workflow (`run-pipeline`). */
function startsChildWorkflows(pipeline: Pipeline): boolean {
  return Object.values(pipeline.jobs).some(
    (job) => Array.isArray(job.steps) && job.steps.some(isRunPipelineStep),
  );
}

/** Why a child can't start: a model step of it has no confirmed cloud model. */
const CHILD_MODELS_UNCONFIRMED =
  "Couldn't start this child workflow. It names models the cloud can't run as written, and no cloud model was chosen for them when the run started. Start the run again to choose them, or run it on This computer.";

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

type CloudRunEventName = (typeof CLOUD_PIPELINE_RUN_EVENTS)[number];

/** The event a delegated child starts from, as the executor runs a child. */
function childEventOf(pipeline: Pipeline): CloudRunEventName {
  const triggers = getTriggerTypes(pipeline.on);
  return !triggers.includes('dispatch') && triggers.includes('workflow')
    ? 'workflow'
    : 'dispatch';
}

/** The event a definition starts from, or null when it does not declare it. */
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

/** Why a definition can't start from the event a request names. */
const EVENT_REFUSALS: Readonly<Record<CloudRunEventName, string>> = {
  dispatch: "This workflow can't be started by hand.",
  workflow: "This workflow can't be started from the Workflows page.",
  plan_ready: "This workflow doesn't start from a plan.",
  task_ready: "This workflow doesn't start from a task.",
};

/** The most refused items an error lists, so its details stay within bounds. */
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
  /**
   * The model steps a cloud run of this definition can't run as written,
   * each with the cloud models the user may confirm instead, and whether
   * saved choices cover them. Refused like a start for everything else.
   */
  preflightModels(
    session: WebCoreSession,
    request: CloudRunModelRequest,
  ): Promise<CloudModelPreflightResult>;
  /**
   * Saves the choices the user confirmed for the preflight it was shown;
   * refused when the definition or the policy changed since, or when a
   * choice doesn't answer exactly one listed item with a listed model.
   */
  saveModelChoices(
    session: WebCoreSession,
    request: CloudRunModelSaveRequest,
  ): Promise<CloudModelPreflightResult>;
  start(
    session: WebCoreSession,
    request: CloudRunStartRequest,
  ): Promise<CloudRunStartResult>;
  /**
   * Starts a child workflow its parent run handed over as a run of its own,
   * in a sandbox for its target (CAN-6868 part 3), as the run's person: the
   * target and the definition are checked as for any start, and the child
   * is admitted at once, outside the account's queue, since its parent holds
   * a slot and waits on it. A resend for the same child answers its run.
   */
  startChild(
    session: WebCoreSession,
    request: CloudRunChildStartRequest,
  ): Promise<CloudRunStartResult>;
  /**
   * The plugin collections and model aliases a same-target child workflow
   * declares (CAN-6868 follow-up 3), resolved as the run's person under the
   * run's owner as a start resolves its run's; null when it declares none.
   * A definition the cloud can't resolve is refused as a start's is.
   */
  resolveChildCapabilities(
    session: WebCoreSession,
    request: { readonly owner: string; readonly document: string },
  ): Promise<CloudRunCapabilities | null>;
  /**
   * A same-target child workflow's definition with the cloud models its
   * run's person chose for it when the run started (CAN-7044), as JSON;
   * null when no step's model changes. Refused, as a start is, when one of
   * its model steps has no choice.
   */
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
  /**
   * Runs a recorded run's pinned snapshot again as a new run (CAN-6214):
   * replay authorization first, then the new run waits for admission as a
   * start does. A resend with the same key answers the run it recorded.
   */
  rerun(
    session: WebCoreSession,
    request: {
      readonly operationId: string;
      /** The new run's operation id; generated when absent. */
      readonly newOperationId?: string;
      readonly idempotencyKey: string;
    },
  ): Promise<CloudRunStartResult>;
  /**
   * Frees an ended or cancelled run's slot and admits the next waiting runs
   * of its account; returns the runs it admitted.
   */
  release(operationId: string): Promise<string[]>;
  /**
   * Queues and admits a recorded child run that never was (CAN-6892): its
   * first start died between its record and its admission. A resend of its
   * start does the same, but a read-only job's variant can't be placed again
   * to rebuild that start, so its parent's answer asks here instead.
   */
  readmitChild(operationId: string): Promise<void>;
  /**
   * Admits the oldest waiting runs of an account up to its cap, as after an
   * administrator raised it (CAN-6377); returns the runs it admitted.
   */
  admitWaiting(queueKey: string): Promise<string[]>;
}

export function createCloudRunService(
  deps: CloudRunServiceDeps,
): CloudRunService {
  const { store } = deps;
  const servedLocations: ReadonlySet<CloudRunLocation['kind']> =
    deps.runLocations ?? new Set();

  /**
   * The pool a run is admitted in: its owner's, or, for a child run in a
   * sandbox of its own, its root run's (CAN-6868 part 3b), since its parent
   * holds a slot of the owner's and waits on it.
   */
  function queueKeyOf(operation: WebCoreOperationView): string {
    const start = cloudRunChildStartOf(operation);
    return operation.record.parentOperationId !== null &&
      start?.child.placement === 'own_sandbox'
      ? cloudRunDelegatedQueueKey(
          start.child.hostExecutionId ?? start.child.rootExecutionId,
        )
      : admissionQueueKeyOf(operation.record.owner);
  }

  /** Whether a child of `parentId` keeps its chain of parents in bounds. */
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

  /** Clears the waiting reason of runs that were just admitted. */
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
      } catch {
        // It moved on (started or cancelled) since; its own writer won.
      }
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
    // Recorded but never queued or never admitted, as when the first start
    // died between its writes: a resend queues it and tries admission again.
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
    // The waiting reason is written before the run enters the queue, so
    // whoever admits it, this start or another one, clears it afterwards.
    // A resend racing that admission may write it again; it clears its own
    // write below once it sees the run admitted.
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
      } catch {
        // It moved on since; its own writer won.
      }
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

  /** The run owner `owner` names, once the caller may act for it. */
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

  /**
   * The plan or task a plan or task run pins (CAN-6327). A run it chains on
   * from counts only when the caller may control it, as a replay does; any
   * plan it can't use is not found, so nothing about it is revealed.
   */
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

  /** The definition, read for the run owner; refused when it has an error. */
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
    // A schedule's timed fire of a live share, on the definition admitted
    // here, so an edit after the scheduler's own check can't slip through
    // (CAN-5782). From its trigger declarations, before any other refusal
    // (an invalid job included), so the scheduler always takes its skip and
    // records its cleanup. A pinned snapshot (`user`) came from a person's
    // save.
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

  /**
   * The parsed definition, once nothing in it is refused outright and the
   * web core serves its source.
   */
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
    // A `user` workflow is only ever a schedule's pinned snapshot here
    // (`cloud-run-workflow-snapshots.ts`, CAN-6914).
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

  /**
   * A project workflow as the checkout the run starts from holds it
   * (CAN-6672): read at the pinned commit for the run's place, refused for a
   * global or Cowork run, which has no repository.
   */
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

  /**
   * Where a start runs (CAN-6672): nothing for a global run, else its
   * project or worktree as the caller may reach it now. A scope the run
   * supervisor doesn't provision yet is refused before anything is read.
   */
  async function locationFor(
    session: WebCoreSession,
    request: Pick<
      CloudRunStartRequestParsed,
      'place' | 'checkout' | 'owner' | 'idempotencyKey'
    >,
  ): Promise<CloudRunLocation | undefined> {
    // A pushed branch resolves to the run owner's cloud worktree on it, its
    // head pinned (CAN-6869), after the receipt was read; a worktree still
    // being set up is refused, recording nothing, for the caller to resend.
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
    // A project's kind is known once it is read.
    if (!servedLocations.has(location.kind)) throw unserved();
    // A local worktree's run pins the head it pushed (CAN-6869).
    return location.kind === 'worktree' && head !== undefined
      ? { ...location, head }
      : location;
  }

  /**
   * The scope a model preflight checks a definition in, with no place named
   * yet: the one that admits the most of it among those served, a worktree
   * before a folder before global (a worktree also serves a folder's
   * workflow and has a checkout's actions).
   */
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

  /**
   * The run's plugin collections and model aliases as the start records
   * them (CAN-6439), or null when it has neither. A collection default
   * the cloud can't provide refuses the start as preflight does; a read that
   * could not complete is retryable, and nothing is recorded.
   */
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

  /**
   * A read of the cloud catalog, the model policy or saved choices that
   * could not complete: retryable, and nothing is recorded or saved.
   */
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

  /**
   * A child workflow's definition with the choices its run's person made for
   * it (CAN-7044), checked against the run owner's catalog and policy now;
   * refused when one of its model steps has none.
   */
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
    /** The saved choices, while `saved` is `current`. */
    readonly current: readonly CloudModelChoice[] | null;
  }

  /** The model steps that need a confirmed cloud model, and saved choices. */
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
    // A workflow with no agent steps, and no child workflow that may have
    // some, needs neither the catalog nor the policy.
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
    // A child workflow's model steps are listed with the run's (CAN-7044),
    // within a budget the check stops at.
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

  /** A start or save whose model steps aren't all confirmed. */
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

  /**
   * The document the run executes: the definition as read when no step
   * needs a replacement, or a copy with the models the user confirmed, in
   * the request or saved earlier and still current. Refused when any listed
   * step has none, or when the request's choices were confirmed for another
   * version of the definition or the policy.
   */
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

  /** The run, its pinned start and pin, once a replay of it is allowed. */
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
    // A delegated child's definition came through its parent (CAN-6868), so
    // access is checked on the definition its tree's root run uses.
    const checked =
      start.data.child === undefined
        ? start.data
        : CloudRunStartParamsSchema.safeParse(
            (await store.get(start.data.child.rootExecutionId))?.startParams,
          ).data;
    if (checked === undefined)
      throw refuse('failed_precondition', "This run can't be replayed.");
    // A project workflow belongs to its project, which the run's owner holds
    // (CAN-6672), and a schedule's workflow snapshot to its person
    // (CAN-6914): a replay runs its pinned snapshot, and there is no stored
    // definition whose owner could have moved.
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
      // Confirmed against what the user was shown, never a later version.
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
      // A schedule's start records its run only while its firing is still
      // launching: one another worker settled since (skipped as unapproved,
      // say) records none (CAN-5782).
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

      // A project workflow is read from the checkout the run starts from,
      // so its place comes first; every other source is read for the owner.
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
      // A managed MCP agent starts runs as `dispatch`, as agents, the CLI
      // and the Portal do everywhere (CAN-5782). Trusted server policy on
      // the session, not the request, so receipts recorded before it keep
      // their fingerprint and replay.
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

      // Every model step the cloud can't run as written runs only with the
      // model the user confirmed: in this request, or saved and still
      // current for this workflow or schedule. Nothing else replaces it.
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
      // Resolved from the pinned document: a confirmed model on an inline
      // alias runs a copy of the alias, which resolves too (CAN-6439).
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
      // Recorded only as every incarnation and replay will read it.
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
      // Saved only once the run is recorded, so a refused start changes
      // nothing. A failed save loses no run: the next one asks again.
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
      // A concurrent resend recorded it first.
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
      // A chain of children ends somewhere: one that started itself would
      // start runs until its budget ran out.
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
      // The target, checked for the run's person as any start's place is:
      // a worktree of a project they hold for the run's owner, or none.
      // A variant runs where its parent's answer cut it from its commit
      // (CAN-6892), a run sandbox of its own.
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
      // No one is there to confirm a model the cloud can't run as written:
      // it runs what the run's person chose when the run started (CAN-7044).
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
      // Its own collections and aliases, resolved as any start's are.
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
        // As the executor runs a child: from `workflow` when it declares
        // that and not `dispatch` (its host launches it so).
        eventName: request.isolatedJob?.eventName ?? childEventOf(pipeline),
        // A variant starts on its parent's event, as its parent did.
        ...(request.isolatedJob?.event === undefined
          ? {}
          : { event: request.isolatedJob.event }),
        inputs: { ...request.inputs },
        runScope,
        ...(location === undefined ? {} : { location }),
        document,
        // Its own replacements, and its children's choices for their starts.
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
        // An agent's run hands its chat to its children, so their host
        // steps are held to what that chat may do.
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
      // A resend that finds it records nothing new.
      if (!created) return answer(operation, true);
      // Admitted at once in the run's own pool, up to its cap; its parent
      // holds a slot of the owner's and waits on it.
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
        // Hashed: the caller's key may take the column's whole length.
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
      // A delegated child runs for the step that started it (CAN-6868).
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
        // The person who reran it started it, not the source's agent.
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

/** The production store: the durable web core run records. */
export const WEB_CORE_CLOUD_RUN_STORE: CloudRunStore = {
  findByReceipt: findWebCoreOperationByReceipt,
  create: createWebCoreOperation,
  get: getWebCoreOperation,
  update: updateWebCoreOperation,
  enqueue: enqueueWebCoreAdmission,
  admitWithin: (queueKey, now) =>
    admitWebCoreAdmissionsWithin(
      queueKey,
      // A run's delegated children have a pool of their own (CAN-6868).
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

/**
 * The web core's cloud run service. No platform pressure signal exists yet:
 * CP-14 caps run sandboxes per account and reports it.
 */
export const webCoreCloudRunService: CloudRunService = createCloudRunService({
  store: WEB_CORE_CLOUD_RUN_STORE,
  // A schedule's pinned workflow snapshot runs too (CAN-6914).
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
  // Loaded lazily: the schedule store reads this module's schemas.
  scheduleFiringGuard: (firingId) => async (tx) =>
    (await import('./cloud-schedule-store')).lockLaunchingFiring(tx, firingId),
  scheduleFiringOpen: async (firingId) =>
    (await import('./cloud-schedule-store')).cloudScheduleFiringLaunching(
      firingId,
    ),
  // An account's run sandbox size limits, as an administrator set them for
  // the person or organization (CAN-6881, CP-52).
  sandboxLimits: cloudRunOwnerSandboxLimits,
  capabilities: resolveCloudRunCapabilitiesFor,
  // The run supervisor delivers them before every incarnation's start and
  // sends their snapshots in it (CAN-6619 part 7).
  capabilityDelivery: true,
  locations: PRISMA_CLOUD_RUN_LOCATIONS,
  // Loaded lazily: the resolver reads GitHub and the worktree create.
  checkouts: async (session, request) =>
    (
      await import('@/lib/web-core/cloud-run-checkout')
    ).webCoreCloudRunCheckouts.resolve(session, request),
  projectDefinitions: PRISMA_CLOUD_RUN_PROJECT_DEFINITIONS,
  // The supervisor provisions repository project folders in their own run
  // sandboxes (CAN-6672 part 2), and worktree and Cowork runs in that
  // place's sandbox (part 3).
  runLocations: new Set(['project', 'cowork', 'worktree']),
  now: () => new Date(),
});
