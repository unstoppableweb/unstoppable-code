import { z } from 'zod';

/**
 * Personal workflow webhooks: an external tool starts one approved workflow
 * on one paired computer through a named binding, follows its lifecycle and
 * reads the binding's selected results.
 *
 * This module is the single wire vocabulary every layer shares:
 *
 * - the binding configuration a person reviews and enables
 *   ({@link workflowWebhookBindingConfigSchema});
 * - the public HTTP API's request, receipt, status and lifecycle event
 *   bodies, its states and its typed error codes;
 * - the calls the hosted worker makes to the selected computer over the
 *   reviewed `webhook-workflow` Remote Control session
 *   ({@link WORKFLOW_WEBHOOK_COMPUTER_CHANNELS}).
 *
 * Authority is split by effect. The computer's core owns the executable
 * binding: it validates a configuration against its own workflow and target
 * authority, records the approved revision, resolves fixed inputs, admits one
 * run per binding and projects results. The hosted service owns token
 * authentication, a routing projection, the request queue and callback
 * delivery. A hosted projection never creates or widens an execution grant:
 * a start names only a binding, its revision, a request ID and the caller's
 * inputs, and the computer refuses anything its record doesn't allow.
 */

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const WORKFLOW_WEBHOOK_LIMITS = {
  /** A start request's JSON body, in bytes. */
  requestBodyBytes: 64 * 1024,
  /** A run's exported results, serialized, in bytes. */
  resultBytes: 64 * 1024,
  /** Named results one binding may export. */
  maxOutputs: 32,
  /** Inputs one binding may fix or expose (a workflow's declared inputs). */
  maxInputs: 64,
  /** Requests waiting for one binding, beyond the active one. */
  maxPendingPerBinding: 100,
  queueDeadlineMinMs: 60_000,
  queueDeadlineMaxMs: 24 * 60 * 60_000,
  queueDeadlineDefaultMs: 60 * 60_000,
  /** Starts per token; a replay of an accepted key costs nothing. */
  startsPerMinute: 20,
  startsPerDay: 500,
  /** Outputs and callback bodies are kept this long after a run settles. */
  resultRetentionMs: 24 * 60 * 60_000,
  /** A request's idempotency tombstone is kept at least this long. */
  tombstoneRetentionMs: 7 * 24 * 60 * 60_000,
  /** The longest binding name, in characters. */
  nameMax: 64,
  /** Bindings one account may hold, of any state. */
  bindingsPerAccountMax: 50,
  /** Tokens one binding may hold. */
  tokensPerBindingMax: 10,
  /** A structured error message, in characters. */
  errorMessageMax: 500,
} as const;

/** A token's purpose. Tokens created before workflows are `message`. */
export const WEBHOOK_TOKEN_PURPOSES = ['message', 'workflow'] as const;
export type WebhookTokenPurpose = (typeof WEBHOOK_TOKEN_PURPOSES)[number];

// ---------------------------------------------------------------------------
// Public API paths
// ---------------------------------------------------------------------------

/** `POST` starts a run of one binding. */
export function workflowWebhookRunsPath(bindingId: string): string {
  return `/api/v1/webhook/workflows/${encodeURIComponent(bindingId)}/runs`;
}

/** `GET` reads one run a token started. */
export function workflowWebhookRunPath(runId: string): string {
  return `/api/v1/webhook/runs/${encodeURIComponent(runId)}`;
}

// ---------------------------------------------------------------------------
// Run states and lifecycle events
// ---------------------------------------------------------------------------

export const WORKFLOW_WEBHOOK_RUN_STATES = [
  'queued',
  'starting',
  'running',
  'needs_approval',
  'waiting_for_input',
  'reconciling',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
] as const;
export type WorkflowWebhookRunState =
  (typeof WORKFLOW_WEBHOOK_RUN_STATES)[number];

export const WORKFLOW_WEBHOOK_TERMINAL_STATES: ReadonlySet<WorkflowWebhookRunState> =
  new Set(['succeeded', 'failed', 'cancelled', 'expired']);

export function isWorkflowWebhookTerminalState(
  state: WorkflowWebhookRunState,
): boolean {
  return WORKFLOW_WEBHOOK_TERMINAL_STATES.has(state);
}

/**
 * States that hold the binding's one slot: from the moment the worker claims
 * a request to the moment its run settles. A paused or reconciling run keeps
 * the slot, so no second run starts while the first might still be live.
 */
export const WORKFLOW_WEBHOOK_SLOT_STATES: ReadonlySet<WorkflowWebhookRunState> =
  new Set([
    'starting',
    'running',
    'needs_approval',
    'waiting_for_input',
    'reconciling',
  ]);

/** Why a queued request hasn't started. */
export const WORKFLOW_WEBHOOK_QUEUE_REASONS = ['busy', 'offline'] as const;
export type WorkflowWebhookQueueReason =
  (typeof WORKFLOW_WEBHOOK_QUEUE_REASONS)[number];

export const WORKFLOW_WEBHOOK_EVENT_TYPES = [
  'run.queued',
  'run.started',
  'run.needs_approval',
  'run.waiting_for_input',
  'run.resumed',
  'run.reconciling',
  'run.succeeded',
  'run.failed',
  'run.cancelled',
  'run.expired',
] as const;
export type WorkflowWebhookEventType =
  (typeof WORKFLOW_WEBHOOK_EVENT_TYPES)[number];

/**
 * The event a transition emits, or null when the transition carries no
 * event (`starting` is internal; a run that moves between two running
 * states without a pause emits nothing). `resumed` is a pause ending.
 */
export function workflowWebhookEventFor(
  from: WorkflowWebhookRunState | null,
  to: WorkflowWebhookRunState,
): WorkflowWebhookEventType | null {
  if (from === to) return null;
  switch (to) {
    case 'queued':
      return from === null ? 'run.queued' : null;
    case 'starting':
      return null;
    case 'running':
      return from === 'needs_approval' ||
        from === 'waiting_for_input' ||
        from === 'reconciling'
        ? 'run.resumed'
        : 'run.started';
    case 'needs_approval':
      return 'run.needs_approval';
    case 'waiting_for_input':
      return 'run.waiting_for_input';
    case 'reconciling':
      return 'run.reconciling';
    case 'succeeded':
      return 'run.succeeded';
    case 'failed':
      return 'run.failed';
    case 'cancelled':
      return 'run.cancelled';
    case 'expired':
      return 'run.expired';
  }
}

/**
 * Whether `to` may follow `from`. Terminal states never change, nothing goes
 * back to `queued`, and a run that started never returns to `starting`.
 * `expired` follows a request that never started: queued, or one the
 * computer refused to admit while it held an earlier run.
 */
export function isWorkflowWebhookTransitionAllowed(
  from: WorkflowWebhookRunState,
  to: WorkflowWebhookRunState,
): boolean {
  if (from === to) return false;
  if (isWorkflowWebhookTerminalState(from)) return false;
  if (to === 'queued') return false;
  if (to === 'starting') return from === 'queued';
  if (to === 'expired')
    return from === 'queued' || from === 'starting' || from === 'reconciling';
  return true;
}

// ---------------------------------------------------------------------------
// Public errors
// ---------------------------------------------------------------------------

/**
 * The public error codes. Statuses: 400 invalid request or inputs, 401
 * invalid token, 403 unavailable or inactive, 404 inaccessible binding or
 * run, 409 disabled/stale binding, busy binding, unavailable computer or
 * idempotency conflict, 410 expired results, 413 too large, 429 limits, 503
 * temporary admission failure.
 */
export const WORKFLOW_WEBHOOK_ERROR_STATUS = {
  invalid_request: 400,
  invalid_inputs: 400,
  invalid_idempotency_key: 400,
  idempotency_key_required: 400,
  callback_url_not_allowed: 400,
  invalid_token: 401,
  not_available: 403,
  account_inactive: 403,
  not_found: 404,
  binding_disabled: 409,
  binding_needs_review: 409,
  binding_busy: 409,
  computer_unavailable: 409,
  idempotency_conflict: 409,
  expired: 410,
  payload_too_large: 413,
  rate_limited: 429,
  queue_full: 429,
  try_again: 503,
} as const;
export type WorkflowWebhookPublicErrorCode =
  keyof typeof WORKFLOW_WEBHOOK_ERROR_STATUS;

/** Per-field input problems, added to an `invalid_inputs` error. */
export const WORKFLOW_WEBHOOK_INPUT_ISSUES = [
  'unknown',
  'fixed',
  'required',
  'type',
  'choice',
  'range',
  'json',
  'too_large',
] as const;
export type WorkflowWebhookInputIssue =
  (typeof WORKFLOW_WEBHOOK_INPUT_ISSUES)[number];

export const workflowWebhookInputFieldErrorSchema = z.strictObject({
  input: z.string(),
  issue: z.enum(WORKFLOW_WEBHOOK_INPUT_ISSUES),
  message: z.string(),
});
export type WorkflowWebhookInputFieldError = z.infer<
  typeof workflowWebhookInputFieldErrorSchema
>;

/**
 * Why a run failed, as the run's `error.code`. `workflow_*` codes describe
 * the workflow's own outcome; `output_*` codes describe result publication
 * after the workflow ran, and keep the workflow's execution outcome beside
 * them; `binding_*`, `computer_*`, `start_refused`, `inputs_rejected` and
 * `target_unavailable` describe admission, when no work started.
 */
export const WORKFLOW_WEBHOOK_RUN_ERROR_CODES = [
  'workflow_failed',
  'workflow_cancelled',
  'output_missing',
  'output_invalid_json',
  'output_too_large',
  'output_unsafe',
  'binding_disabled',
  'binding_revision_changed',
  'binding_needs_review',
  'binding_missing',
  'token_revoked',
  'not_available',
  'computer_unsupported',
  'computer_unavailable',
  'inputs_rejected',
  'target_unavailable',
  'start_refused',
  'execution_missing',
  'queue_deadline',
] as const;
export type WorkflowWebhookRunErrorCode =
  (typeof WORKFLOW_WEBHOOK_RUN_ERROR_CODES)[number];

export const workflowWebhookRunErrorSchema = z.strictObject({
  code: z.enum(WORKFLOW_WEBHOOK_RUN_ERROR_CODES),
  message: z.string().max(WORKFLOW_WEBHOOK_LIMITS.errorMessageMax),
});
export type WorkflowWebhookRunError = z.infer<
  typeof workflowWebhookRunErrorSchema
>;

// ---------------------------------------------------------------------------
// Binding configuration
// ---------------------------------------------------------------------------

const ID = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:@/+-]*$/);

/**
 * The saved workflow a binding runs. `user` is a workflow saved in the
 * person's library on that computer, including a reviewed installed copy of
 * a shared workflow; `project` is a repository workflow file, identified by
 * its project, repository and file name. Bundled, curated and live shared
 * definitions are not bindable: install a local copy first.
 */
export const workflowWebhookWorkflowRefSchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('user'),
    pipelineId: ID,
  }),
  z.strictObject({
    source: z.literal('project'),
    pipelineId: ID,
    projectId: ID,
    repoId: ID.optional(),
    fileName: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^/\\]+\.ya?ml$/),
  }),
]);
export type WorkflowWebhookWorkflowRef = z.infer<
  typeof workflowWebhookWorkflowRefSchema
>;

/**
 * The exact identity a workflow page matches bindings by: source, project,
 * repository and file or saved ID. Never the display name or a host path.
 */
export function workflowWebhookWorkflowKey(
  ref: WorkflowWebhookWorkflowRef,
): string {
  return ref.source === 'user'
    ? `user:${ref.pipelineId}`
    : `project:${ref.projectId}:${ref.repoId ?? ''}:${ref.fileName}`;
}

/** Where the run happens on the computer. */
export const workflowWebhookDestinationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('global') }),
  z.strictObject({ kind: z.literal('project'), projectId: ID }),
  z.strictObject({
    kind: z.literal('task'),
    projectId: ID,
    taskId: ID,
  }),
]);
export type WorkflowWebhookDestination = z.infer<
  typeof workflowWebhookDestinationSchema
>;

const inputValueSchema: z.ZodType<WorkflowWebhookInputValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.array(inputValueSchema),
    z.record(z.string(), inputValueSchema),
  ]),
);
/** A JSON input value, as a request or a fixed value carries it. */
export type WorkflowWebhookInputValue =
  | null
  | string
  | number
  | boolean
  | WorkflowWebhookInputValue[]
  | { [key: string]: WorkflowWebhookInputValue };
export const workflowWebhookInputValueSchema = inputValueSchema;

const INPUT_NAME = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_-]*$/);

/**
 * Which declared inputs the caller may send, and the values fixed for the
 * rest. A fixed input can never be overridden by a request. An input that is
 * neither keeps its declared default.
 */
export const workflowWebhookInputPolicySchema = z
  .strictObject({
    exposed: z.array(INPUT_NAME).max(WORKFLOW_WEBHOOK_LIMITS.maxInputs),
    fixed: z.record(INPUT_NAME, inputValueSchema),
  })
  .refine(
    (policy) =>
      new Set(policy.exposed).size === policy.exposed.length &&
      policy.exposed.every((name) => !(name in policy.fixed)) &&
      Object.keys(policy.fixed).length <= WORKFLOW_WEBHOOK_LIMITS.maxInputs,
    { message: 'An input is either exposed or fixed, once.' },
  );
export type WorkflowWebhookInputPolicy = z.infer<
  typeof workflowWebhookInputPolicySchema
>;

const OUTPUT_NAME = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z_][A-Za-z0-9_-]*$/);

/** One exported result: a declared job output and how to decode it. */
export const workflowWebhookOutputSelectorSchema = z.strictObject({
  jobId: z.string().min(1).max(128),
  output: z.string().min(1).max(128),
  decode: z.enum(['string', 'json']),
  required: z.boolean(),
});
export type WorkflowWebhookOutputSelector = z.infer<
  typeof workflowWebhookOutputSelectorSchema
>;

export const workflowWebhookOutputMappingSchema = z
  .record(OUTPUT_NAME, workflowWebhookOutputSelectorSchema)
  .refine(
    (mapping) =>
      Object.keys(mapping).length <= WORKFLOW_WEBHOOK_LIMITS.maxOutputs,
    {
      message: `Export at most ${WORKFLOW_WEBHOOK_LIMITS.maxOutputs} results.`,
    },
  );
export type WorkflowWebhookOutputMapping = z.infer<
  typeof workflowWebhookOutputMappingSchema
>;

export const workflowWebhookQueuePolicySchema = z.strictObject({
  /** While a run is active: wait in FIFO order, or refuse at once. */
  busy: z.enum(['queue', 'reject']),
  /** While the computer is offline: refuse at once, or wait. */
  offline: z.enum(['refuse', 'wait']),
  /** How long an accepted request may wait to start. */
  deadlineMs: z
    .number()
    .int()
    .min(WORKFLOW_WEBHOOK_LIMITS.queueDeadlineMinMs)
    .max(WORKFLOW_WEBHOOK_LIMITS.queueDeadlineMaxMs),
});
export type WorkflowWebhookQueuePolicy = z.infer<
  typeof workflowWebhookQueuePolicySchema
>;

export const DEFAULT_WORKFLOW_WEBHOOK_QUEUE_POLICY: WorkflowWebhookQueuePolicy =
  {
    busy: 'queue',
    offline: 'refuse',
    deadlineMs: WORKFLOW_WEBHOOK_LIMITS.queueDeadlineDefaultMs,
  };

/** Everything a person reviews and enables. */
export const workflowWebhookBindingConfigSchema = z.strictObject({
  name: z.string().trim().min(1).max(WORKFLOW_WEBHOOK_LIMITS.nameMax),
  workflow: workflowWebhookWorkflowRefSchema,
  destination: workflowWebhookDestinationSchema,
  inputs: workflowWebhookInputPolicySchema,
  outputs: workflowWebhookOutputMappingSchema,
  queue: workflowWebhookQueuePolicySchema,
});
export type WorkflowWebhookBindingConfig = z.infer<
  typeof workflowWebhookBindingConfigSchema
>;

// ---------------------------------------------------------------------------
// The input contract the hosted service validates against
// ---------------------------------------------------------------------------

/**
 * One declared input, as the workflow's Manual trigger declares it. The
 * computer publishes these for exposed inputs only; fixed values stay on the
 * computer.
 */
export const workflowWebhookInputDefSchema = z.strictObject({
  type: z.enum(['string', 'boolean', 'number', 'choice', 'json']),
  required: z.boolean(),
  hasDefault: z.boolean(),
  description: z.string().max(1_000).optional(),
  options: z.array(z.string().max(500)).max(500).optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
});
export type WorkflowWebhookInputDef = z.infer<
  typeof workflowWebhookInputDefSchema
>;

/**
 * What the hosted service may know about an enabled revision: the exposed
 * input contract, the names fixed on the computer (so a request naming one
 * is refused early without revealing its value) and the exported result
 * names with their decoding.
 */
export const workflowWebhookManifestSchema = z.strictObject({
  exposedInputs: z.record(INPUT_NAME, workflowWebhookInputDefSchema),
  fixedInputNames: z.array(INPUT_NAME),
  outputs: z.record(
    OUTPUT_NAME,
    z.strictObject({
      decode: z.enum(['string', 'json']),
      required: z.boolean(),
    }),
  ),
});
export type WorkflowWebhookManifest = z.infer<
  typeof workflowWebhookManifestSchema
>;

// ---------------------------------------------------------------------------
// The public API bodies
// ---------------------------------------------------------------------------

/** `POST …/runs` body. */
export const workflowWebhookStartBodySchema = z.strictObject({
  inputs: z.record(z.string(), inputValueSchema).optional(),
  callbackUrl: z.string().optional(),
});
export type WorkflowWebhookStartBody = z.infer<
  typeof workflowWebhookStartBodySchema
>;

/** The `202` (first acceptance) and `200` (replay) receipt. */
export interface WorkflowWebhookReceipt {
  readonly runId: string;
  readonly status: WorkflowWebhookRunState;
  readonly statusUrl: string;
}

export const WORKFLOW_WEBHOOK_CALLBACK_DELIVERY_STATES = [
  'none',
  'pending',
  'delivered',
  'failed',
] as const;
export type WorkflowWebhookCallbackDeliveryState =
  (typeof WORKFLOW_WEBHOOK_CALLBACK_DELIVERY_STATES)[number];

/**
 * Exported results, or why they weren't: `exported` with the named values,
 * `pending` before the run settles, `none` for a run that settled without
 * succeeding, `failed` when publication itself failed (see the run error).
 */
export type WorkflowWebhookOutputsState =
  | 'pending'
  | 'exported'
  | 'none'
  | 'failed';

/** The run's execution on the computer, once admitted. */
export interface WorkflowWebhookExecutionRef {
  readonly executionId: string;
  /** The workflow's own outcome, independent of result publication. */
  readonly status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled';
  /** Opens the run in the app, under normal account and project access. */
  readonly appLink: string;
}

/**
 * `GET /api/v1/webhook/runs/{runId}` and every callback's state: one
 * projection, one serializer ({@link serializeWorkflowWebhookRun}).
 */
export interface WorkflowWebhookRunView {
  readonly runId: string;
  readonly bindingId: string;
  readonly bindingRevision: string;
  readonly status: WorkflowWebhookRunState;
  readonly queueReason: WorkflowWebhookQueueReason | null;
  /** Authoritative pause reasons, never all read as approvals. */
  readonly pauseReasons: readonly WorkflowWebhookPauseReason[];
  readonly sequence: number;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly deadlineAt: string;
  readonly execution: WorkflowWebhookExecutionRef | null;
  readonly outputsState: WorkflowWebhookOutputsState;
  readonly outputs: Readonly<Record<string, WorkflowWebhookInputValue>> | null;
  readonly error: WorkflowWebhookRunError | null;
  readonly callback: {
    readonly state: WorkflowWebhookCallbackDeliveryState;
    readonly attempts: number;
    readonly lastError: string | null;
  };
}

export const WORKFLOW_WEBHOOK_PAUSE_REASONS = [
  'approval',
  'input',
  'other',
] as const;
export type WorkflowWebhookPauseReason =
  (typeof WORKFLOW_WEBHOOK_PAUSE_REASONS)[number];

/** The public JSON body of a run view. Field order is stable. */
export function serializeWorkflowWebhookRun(
  view: WorkflowWebhookRunView,
): Record<string, unknown> {
  return {
    runId: view.runId,
    bindingId: view.bindingId,
    bindingRevision: view.bindingRevision,
    status: view.status,
    queueReason: view.queueReason,
    pauseReasons: [...view.pauseReasons],
    sequence: view.sequence,
    createdAt: view.createdAt,
    startedAt: view.startedAt,
    finishedAt: view.finishedAt,
    deadlineAt: view.deadlineAt,
    execution: view.execution,
    outputsState: view.outputsState,
    outputs: view.outputs,
    error: view.error,
    callback: view.callback,
  };
}

/** One lifecycle event, as polled state and as a callback body. */
export interface WorkflowWebhookEventBody {
  readonly type: WorkflowWebhookEventType;
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly sequence: number;
  readonly runId: string;
  readonly bindingId: string;
  readonly status: WorkflowWebhookRunState;
  readonly occurredAt: string;
  readonly queueReason?: WorkflowWebhookQueueReason;
  readonly pauseReasons?: readonly WorkflowWebhookPauseReason[];
  readonly execution?: WorkflowWebhookExecutionRef;
  readonly outputs?: Readonly<Record<string, WorkflowWebhookInputValue>>;
  readonly error?: WorkflowWebhookRunError;
}

/**
 * The event body a transition emits, from the same projection GET serves.
 * Results ride only on `run.succeeded`; never input values.
 */
export function workflowWebhookEventBody(
  type: WorkflowWebhookEventType,
  eventId: string,
  view: WorkflowWebhookRunView,
  occurredAt: string,
): WorkflowWebhookEventBody {
  return {
    type,
    schemaVersion: 1,
    eventId,
    sequence: view.sequence,
    runId: view.runId,
    bindingId: view.bindingId,
    status: view.status,
    occurredAt,
    ...(view.queueReason === null ? {} : { queueReason: view.queueReason }),
    ...(view.pauseReasons.length === 0
      ? {}
      : { pauseReasons: [...view.pauseReasons] }),
    ...(view.execution === null ? {} : { execution: view.execution }),
    ...(type === 'run.succeeded' && view.outputs !== null
      ? { outputs: view.outputs }
      : {}),
    ...(view.error === null ? {} : { error: view.error }),
  };
}

// ---------------------------------------------------------------------------
// The computer's calls (the `webhook-workflow` Remote Control session)
// ---------------------------------------------------------------------------

/**
 * The calls the hosted worker makes on the selected computer, each served
 * by the computer's binding authority and nothing else. A session whose
 * verified delegation names the `webhook-workflow` first-party client may
 * make only these, with exactly these argument shapes
 * (`hostedInvocationAllowed`). A computer released before this feature
 * doesn't know that client and refuses the handshake, which the web reads as
 * "update the app".
 */
export const WORKFLOW_WEBHOOK_COMPUTER_CHANNELS = {
  /** Eligible saved workflows and destinations, for the setup wizard. */
  catalog: 'workflow-webhooks:catalog',
  /** Validate and record an approved configuration revision. */
  publish: 'workflow-webhooks:publish',
  /** Stop a binding from starting new work. */
  disable: 'workflow-webhooks:disable',
  /** Whether each binding's workflow still matches its reviewed revision. */
  health: 'workflow-webhooks:health',
  /** Admit one request, or replay the admission it already has. */
  start: 'workflow-webhooks:start',
  /** One admitted request's execution, pauses and results. */
  status: 'workflow-webhooks:status',
} as const;
export type WorkflowWebhookComputerChannel =
  (typeof WORKFLOW_WEBHOOK_COMPUTER_CHANNELS)[keyof typeof WORKFLOW_WEBHOOK_COMPUTER_CHANNELS];

/** Every call is versioned; an unknown version is refused. */
export const WORKFLOW_WEBHOOK_COMPUTER_SCHEMA_VERSION = 1;

const BINDING_ID = z.string().uuid();
const RUN_ID = z.string().uuid();
const REVISION = z
  .string()
  .regex(/^[0-9a-f]{16,64}$/)
  .max(64);

export const workflowWebhookCatalogRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
});

/** One declared job output a binding may export. */
export const workflowWebhookCatalogOutputSchema = z.strictObject({
  jobId: z.string().min(1).max(128),
  jobName: z.string().max(256),
  output: z.string().min(1).max(128),
  /** Matrix jobs produce one value per variant: not exportable. */
  matrix: z.boolean(),
});

export const WORKFLOW_WEBHOOK_INELIGIBLE_REASONS = [
  'no_manual_trigger',
  'invalid_definition',
  'unsaved',
  'shared_not_installed',
  'read_only',
] as const;

export const workflowWebhookCatalogWorkflowSchema = z.strictObject({
  ref: workflowWebhookWorkflowRefSchema,
  key: z.string().min(1).max(1_024),
  name: z.string().max(256),
  description: z.string().max(2_000).optional(),
  /** The definition revision a binding would review. */
  definitionRevision: REVISION,
  /** `global`, `directory` and `worktree` scopes the workflow declares. */
  scopes: z.array(z.enum(['global', 'directory', 'worktree'])),
  inputs: z.record(INPUT_NAME, workflowWebhookInputDefSchema),
  /** Fixed values a binding might show, for declared defaults only. */
  outputs: z.array(workflowWebhookCatalogOutputSchema),
  eligible: z.boolean(),
  ineligibleReason: z.enum(WORKFLOW_WEBHOOK_INELIGIBLE_REASONS).optional(),
});
export type WorkflowWebhookCatalogWorkflow = z.infer<
  typeof workflowWebhookCatalogWorkflowSchema
>;

export const workflowWebhookCatalogProjectSchema = z.strictObject({
  projectId: ID,
  name: z.string().max(256),
  kind: z.enum(['code', 'cowork']),
  tasks: z.array(z.strictObject({ taskId: ID, name: z.string().max(256) })),
});
export type WorkflowWebhookCatalogProject = z.infer<
  typeof workflowWebhookCatalogProjectSchema
>;

export const workflowWebhookCatalogResultSchema = z.strictObject({
  workflows: z.array(workflowWebhookCatalogWorkflowSchema),
  projects: z.array(workflowWebhookCatalogProjectSchema),
});
export type WorkflowWebhookCatalog = z.infer<
  typeof workflowWebhookCatalogResultSchema
>;

export const workflowWebhookPublishRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  bindingId: BINDING_ID,
  /** The hosted publication this revision completes; replays are no-ops. */
  publicationKey: z.string().uuid(),
  /** The definition revision the person reviewed. */
  definitionRevision: REVISION,
  config: workflowWebhookBindingConfigSchema,
  /**
   * Fixed inputs whose value the computer keeps from the binding's current
   * revision. The hosted service never holds an enabled binding's fixed
   * values, so a revision refresh names them instead of resending them.
   */
  retainedFixed: z.array(INPUT_NAME).max(WORKFLOW_WEBHOOK_LIMITS.maxInputs),
});
export type WorkflowWebhookPublishRequest = z.infer<
  typeof workflowWebhookPublishRequestSchema
>;

export const WORKFLOW_WEBHOOK_PUBLISH_REFUSALS = [
  'workflow_missing',
  'workflow_changed',
  'workflow_ineligible',
  'destination_invalid',
  'inputs_invalid',
  'outputs_invalid',
  'not_available',
  /** A later save replaced this publication; it answers nothing again. */
  'publication_superseded',
] as const;
export type WorkflowWebhookPublishRefusal =
  (typeof WORKFLOW_WEBHOOK_PUBLISH_REFUSALS)[number];

export const workflowWebhookPublishResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    /** The configuration revision the computer recorded. */
    revision: REVISION,
    definitionRevision: REVISION,
    manifest: workflowWebhookManifestSchema,
    display: z.strictObject({
      workflowName: z.string().max(256),
      destination: z.string().max(512),
    }),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(WORKFLOW_WEBHOOK_PUBLISH_REFUSALS),
    message: z.string().max(WORKFLOW_WEBHOOK_LIMITS.errorMessageMax),
  }),
]);
export type WorkflowWebhookPublishResult = z.infer<
  typeof workflowWebhookPublishResultSchema
>;

export const workflowWebhookDisableRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  bindingId: BINDING_ID,
});

export const workflowWebhookHealthRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  bindingIds: z
    .array(BINDING_ID)
    .max(WORKFLOW_WEBHOOK_LIMITS.bindingsPerAccountMax),
});

export const workflowWebhookHealthResultSchema = z.strictObject({
  bindings: z.array(
    z.strictObject({
      bindingId: BINDING_ID,
      state: z.enum(['current', 'needs_review', 'missing', 'disabled']),
      revision: REVISION.nullable(),
      /** The definition revision on disk now, for the review screen. */
      definitionRevision: REVISION.nullable(),
    }),
  ),
});
export type WorkflowWebhookHealth = z.infer<
  typeof workflowWebhookHealthResultSchema
>;

export const workflowWebhookStartRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  bindingId: BINDING_ID,
  revision: REVISION,
  runId: RUN_ID,
  inputs: z.record(z.string(), inputValueSchema),
  bindingName: z.string().max(WORKFLOW_WEBHOOK_LIMITS.nameMax),
});
export type WorkflowWebhookStartRequest = z.infer<
  typeof workflowWebhookStartRequestSchema
>;

export const WORKFLOW_WEBHOOK_START_REFUSALS = [
  'binding_missing',
  'binding_disabled',
  'binding_revision_changed',
  'binding_needs_review',
  'binding_busy',
  'inputs_rejected',
  'target_unavailable',
  'start_refused',
  'not_available',
] as const;
export type WorkflowWebhookStartRefusal =
  (typeof WORKFLOW_WEBHOOK_START_REFUSALS)[number];

export const workflowWebhookStartResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    executionId: z.string().min(1).max(128),
    /** True when this request was already admitted: nothing new started. */
    replayed: z.boolean(),
    projectId: z.string().max(256).nullable(),
    worktreeId: z.string().max(256).nullable(),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(WORKFLOW_WEBHOOK_START_REFUSALS),
    message: z.string().max(WORKFLOW_WEBHOOK_LIMITS.errorMessageMax),
    inputErrors: z.array(workflowWebhookInputFieldErrorSchema).optional(),
  }),
]);
export type WorkflowWebhookStartResult = z.infer<
  typeof workflowWebhookStartResultSchema
>;

export const workflowWebhookStatusRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  bindingId: BINDING_ID,
  runId: RUN_ID,
});

/**
 * One admitted request on the computer. `not_admitted` is durable: the
 * computer records an admission before any workflow side effect, so a
 * request it has no record of never started there and a start with the same
 * request ID is safe. `revision` orders updates: the hosted projection
 * ignores an older one. `starting` is an admission whose start hasn't
 * produced an execution yet, still running or interrupted: sending the same
 * start again resumes it. `missing` is an execution that is gone. Neither
 * has an execution, so their `revision` is 0 and is never compared.
 */
export const workflowWebhookStatusResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('not_admitted') }),
  z.strictObject({
    state: z.literal('admitted'),
    executionId: z.string().min(1).max(128),
    revision: z.number().int().nonnegative(),
    execution: z.enum([
      'pending',
      'running',
      'paused',
      'success',
      'failure',
      'cancelled',
      'starting',
      'missing',
    ]),
    pauseReasons: z.array(z.enum(WORKFLOW_WEBHOOK_PAUSE_REASONS)),
    projectId: z.string().max(256).nullable(),
    worktreeId: z.string().max(256).nullable(),
    /** Present once the execution settled successfully. */
    outputs: z
      .discriminatedUnion('ok', [
        z.strictObject({
          ok: z.literal(true),
          values: z.record(OUTPUT_NAME, inputValueSchema),
        }),
        z.strictObject({
          ok: z.literal(false),
          error: workflowWebhookRunErrorSchema,
        }),
      ])
      .optional(),
    error: z.string().max(WORKFLOW_WEBHOOK_LIMITS.errorMessageMax).optional(),
  }),
]);
export type WorkflowWebhookComputerStatus = z.infer<
  typeof workflowWebhookStatusResultSchema
>;

/** The request schema each computer call takes, by channel. */
export const WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS = {
  [WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.catalog]:
    workflowWebhookCatalogRequestSchema,
  [WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.publish]:
    workflowWebhookPublishRequestSchema,
  [WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.disable]:
    workflowWebhookDisableRequestSchema,
  [WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.health]:
    workflowWebhookHealthRequestSchema,
  [WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.start]: workflowWebhookStartRequestSchema,
  [WORKFLOW_WEBHOOK_COMPUTER_CHANNELS.status]:
    workflowWebhookStatusRequestSchema,
} as const satisfies Record<WorkflowWebhookComputerChannel, z.ZodType>;

/**
 * The execution ID a request's run gets on the computer: stable for the
 * binding and request, so a replayed start finds the execution it already
 * made instead of creating another. Hex only, well inside execution ID rules.
 */
export function workflowWebhookExecutionIdFrom(hexDigest: string): string {
  return `webhook-${hexDigest.slice(0, 32)}`;
}

/** The message every `not_available` refusal explains. */
export const WORKFLOW_WEBHOOK_UNAVAILABLE_MESSAGE =
  "Workflow webhooks aren't available for this account.";
