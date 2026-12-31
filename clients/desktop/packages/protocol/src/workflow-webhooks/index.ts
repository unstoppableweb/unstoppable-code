import { z } from 'zod';

export const WORKFLOW_WEBHOOK_LIMITS = {
  requestBodyBytes: 64 * 1024,
  resultBytes: 64 * 1024,
  maxOutputs: 32,
  maxInputs: 64,
  maxPendingPerBinding: 100,
  queueDeadlineMinMs: 60_000,
  queueDeadlineMaxMs: 24 * 60 * 60_000,
  queueDeadlineDefaultMs: 60 * 60_000,
  startsPerMinute: 20,
  startsPerDay: 500,
  resultRetentionMs: 24 * 60 * 60_000,
  tombstoneRetentionMs: 7 * 24 * 60 * 60_000,
  nameMax: 64,
  bindingsPerAccountMax: 50,
  tokensPerBindingMax: 10,
  errorMessageMax: 500,
} as const;

export const WEBHOOK_TOKEN_PURPOSES = ['message', 'workflow'] as const;
export type WebhookTokenPurpose = (typeof WEBHOOK_TOKEN_PURPOSES)[number];

export function workflowWebhookRunsPath(bindingId: string): string {
  return `/api/v1/webhook/workflows/${encodeURIComponent(bindingId)}/runs`;
}

export function workflowWebhookRunPath(runId: string): string {
  return `/api/v1/webhook/runs/${encodeURIComponent(runId)}`;
}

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

export const WORKFLOW_WEBHOOK_RUN_ERROR_CODES = [
  'workflow_failed',
  'needs_sign_in',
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

const ID = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:@/+-]*$/);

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

export function workflowWebhookWorkflowKey(
  ref: WorkflowWebhookWorkflowRef,
): string {
  return ref.source === 'user'
    ? `user:${ref.pipelineId}`
    : `project:${ref.projectId}:${ref.repoId ?? ''}:${ref.fileName}`;
}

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
  busy: z.enum(['queue', 'reject']),
  offline: z.enum(['refuse', 'wait']),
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

export const workflowWebhookStartBodySchema = z.strictObject({
  inputs: z.record(z.string(), inputValueSchema).optional(),
  callbackUrl: z.string().optional(),
});
export type WorkflowWebhookStartBody = z.infer<
  typeof workflowWebhookStartBodySchema
>;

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

export type WorkflowWebhookOutputsState =
  | 'pending'
  | 'exported'
  | 'none'
  | 'failed';

export interface WorkflowWebhookExecutionRef {
  readonly executionId: string;
  readonly status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled';
  readonly appLink: string;
}

export interface WorkflowWebhookRunView {
  readonly runId: string;
  readonly bindingId: string;
  readonly bindingRevision: string;
  readonly status: WorkflowWebhookRunState;
  readonly queueReason: WorkflowWebhookQueueReason | null;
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

export const WORKFLOW_WEBHOOK_COMPUTER_CHANNELS = {
  catalog: 'workflow-webhooks:catalog',
  publish: 'workflow-webhooks:publish',
  disable: 'workflow-webhooks:disable',
  health: 'workflow-webhooks:health',
  start: 'workflow-webhooks:start',
  status: 'workflow-webhooks:status',
} as const;
export type WorkflowWebhookComputerChannel =
  (typeof WORKFLOW_WEBHOOK_COMPUTER_CHANNELS)[keyof typeof WORKFLOW_WEBHOOK_COMPUTER_CHANNELS];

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

export const workflowWebhookCatalogOutputSchema = z.strictObject({
  jobId: z.string().min(1).max(128),
  jobName: z.string().max(256),
  output: z.string().min(1).max(128),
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
  definitionRevision: REVISION,
  scopes: z.array(z.enum(['global', 'directory', 'worktree'])),
  inputs: z.record(INPUT_NAME, workflowWebhookInputDefSchema),
  outputs: z.array(workflowWebhookCatalogOutputSchema),
  browserSites: z.array(z.string().min(1)).optional(),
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
  publicationKey: z.string().uuid(),
  definitionRevision: REVISION,
  config: workflowWebhookBindingConfigSchema,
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
  'publication_superseded',
] as const;
export type WorkflowWebhookPublishRefusal =
  (typeof WORKFLOW_WEBHOOK_PUBLISH_REFUSALS)[number];

export const workflowWebhookPublishResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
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

export const WORKFLOW_WEBHOOK_FAILURE_REASONS = ['needs_sign_in'] as const;
export type WorkflowWebhookFailureReason =
  (typeof WORKFLOW_WEBHOOK_FAILURE_REASONS)[number];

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
    failureReason: z.enum(WORKFLOW_WEBHOOK_FAILURE_REASONS).optional(),
  }),
]);
export type WorkflowWebhookComputerStatus = z.infer<
  typeof workflowWebhookStatusResultSchema
>;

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

export function workflowWebhookExecutionIdFrom(hexDigest: string): string {
  return `webhook-${hexDigest.slice(0, 32)}`;
}

export const WORKFLOW_WEBHOOK_UNAVAILABLE_MESSAGE =
  "Workflow webhooks aren't available for this account.";
