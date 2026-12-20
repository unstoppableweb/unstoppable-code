import { z } from 'zod';
import { THINKING_LEVELS } from '../../thinking';
import { boundedRecord } from '../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
} from '../errors';
import {
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_HELPER_FAILED_CODE,
  WORKER_AGENT_HELPER_MODEL_MAX,
  WorkerAgentHelperUsageSchema,
  type WorkerAgentHelperKind,
} from './agent-helpers';
import { WORKER_AGENT_APPROVAL_MODES } from './agent-turns';

/*
 * `worker.agent.hostRequests` and `worker.agent.hostRequest.respond`
 * (CAN-9909): the agent worker raises a request its owner settles, in the
 * shape of `worker.pipeline.hostRequests` (CAN-5771). The owner is Electron
 * main, which keeps the lookups and OS capabilities that stay in the desktop
 * shell (signed-in account, credentials, billing state, app packaging flag,
 * and power-save wake lock). Admitted kinds:
 * - `helper.policy.check`: whether the stored organization model policy
 *   blocks a helper's model;
 * - `helper.route.resolve`: the route a helper runs on. The answer carries
 *   the SDK model, harness, Codex provider block and Ollama or E2E-mock env,
 *   never an encryption key. An account-proxy, model-gateway or AI Credits
 *   route is answered `unavailable` with its reason and no env: its loopback
 *   proxy env stays with the owner (CAN-9909 QR-4);
 * - `helper.route.release`: release the gateway routes a resolved route
 *   holds;
 * - `owner.app.isPackaged`: whether the owning desktop app is a packaged build;
 * - `owner.wakeLock.acquire` / `owner.wakeLock.release`: acquire or release a
 *   scoped system sleep blocker held on the owning desktop app;
 * - `owner.model.routing` / `owner.model.invocation`: flag-only model routing
 *   and harness invocation probes for a running agent turn. The owner
 *   unregisters any ephemeral proxy session before responding and returns
 *   non-secret route flags only—never keys, tokens, headers, URLs,
 *   environment values, or account-proxy connection ids. (Leased proxy routes
 *   for real daemon turns arrive with provider spawn.)
 * - `claudeWorker.approval.open` / `claudeWorker.approval.check` /
 *   `claudeWorker.approval.close` (CAN-9909 B2): a Claude worker the daemon
 *   runs asks the owner's shared approval service about each tool call. The
 *   owner keeps one unattended approval session per open worker session
 *   (no window, so a check that would prompt is denied) and answers allow or
 *   deny. Fail closed: an unknown or closed session, an owner that did not
 *   opt in, no answer, or a timeout is a denial. Inert until the daemon
 *   worker runner (B4) raises them.
 * Only the owner holds `worker.agent.host`; interface callers never reach
 * these operations.
 */

export const WORKER_AGENT_HOST_REQUEST_KINDS = [
  'helper.policy.check',
  'helper.route.resolve',
  'helper.route.release',
  'owner.app.isPackaged',
  'owner.wakeLock.acquire',
  'owner.wakeLock.release',
  'owner.model.routing',
  'owner.model.invocation',
  'claudeWorker.approval.open',
  'claudeWorker.approval.check',
  'claudeWorker.approval.close',
] as const;
export type WorkerAgentHostRequestKind =
  (typeof WORKER_AGENT_HOST_REQUEST_KINDS)[number];

export const WORKER_AGENT_HOST_REQUEST_ERROR_CODES = [
  'worker.agent.hostRequestNotFound',
] as const;

/** At most this many host requests wait for the owner at once. */
export const WORKER_AGENT_HOST_REQUESTS_PENDING_MAX = 256;

const id = z.string().min(1).max(512);
const optId = id.optional();
const model = z.string().min(1).max(256);
const timestamp = z.iso.datetime({ offset: true });
const message = z.string().min(1).max(1_024);
const flag = z.boolean();

export const WorkerAgentHostWorkOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: z.string().min(1).max(128),
  }),
]);

/**
 * The owner a helper is bound to. Absent keeps the owner the host resolves
 * from the workspace; `null` is an explicit override to none.
 */
const boundOwner = WorkerAgentHostWorkOwnerSchema.nullable().optional();

export const WorkerAgentHelperRoutingSchema = z.strictObject({
  onDeviceOnly: flag,
  preserveModelSelection: flag.optional(),
  personalGatewaySwap: flag.optional(),
  allowNoNativeAuthFallback: flag.optional(),
});

export const WorkerAgentHelperPolicyCheckRequestSchema = z.strictObject({
  kind: z.literal('helper.policy.check'),
  model,
  workspaceId: optId,
  workOwner: boundOwner,
});

export const WorkerAgentHelperRouteResolveRequestSchema = z.strictObject({
  kind: z.literal('helper.route.resolve'),
  model,
  workspaceId: optId,
  workOwner: boundOwner,
  routing: WorkerAgentHelperRoutingSchema,
});

export const WorkerAgentHelperRouteReleaseRequestSchema = z.strictObject({
  kind: z.literal('helper.route.release'),
  leaseId: id,
});

const ownerModelHarness = z.enum(['claude', 'codex']);
export type WorkerAgentOwnerModelHarness = z.output<typeof ownerModelHarness>;

const ownerModelReqBase = {
  turnRunId: id,
  model: model.optional(),
  routeSessionId: id,
  workspaceId: optId,
  worktreeId: optId,
  workOwner: boundOwner,
};

/*
 * Claude worker tool approvals (CAN-9909 B2). The worker session id is the
 * daemon's own id for one worker launch; the owner answers checks only for
 * a session it opened and has not closed.
 */

/** At most this many Claude worker approval sessions are open on an owner. */
export const WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX = 64;
/** The largest tool input, as JSON, an approval check carries. */
export const WORKER_AGENT_CLAUDE_WORKER_TOOL_INPUT_MAX = 1_048_576;

/**
 * The fixed session rules a worker launch may ask for, the same ones the
 * desktop worker service seeds: native tool discovery, the structured
 * result tool, the Ledger tools and the pipeline agent action tools. A
 * daemon never names a rule target of its own.
 */
export const WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES = [
  'toolSearch',
  'reportStructuredResult',
  'ledgerTools',
  'pipelineAgentActions',
] as const;
export type WorkerAgentClaudeWorkerApprovalAllowance =
  (typeof WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES)[number];

const workerSessionId = z.string().min(1).max(128);

export const WorkerAgentClaudeWorkerApprovalOpenRequestSchema = z.strictObject({
  kind: z.literal('claudeWorker.approval.open'),
  workerSessionId,
  /**
   * The workspace and worktree whose approval rules apply. No chat id: a
   * worker's session never stands in for a chat's own approval session.
   */
  workspaceId: optId,
  worktreeId: optId,
  /** The worker's working directory, which tool paths are checked against. */
  cwd: z.string().min(1).max(4_096),
  mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
  /** The launch runs in plan mode: read-only tools only. */
  planMode: flag,
  allowances: z
    .array(z.enum(WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES))
    .max(WORKER_AGENT_CLAUDE_WORKER_APPROVAL_ALLOWANCES.length),
});

export const WorkerAgentClaudeWorkerApprovalCheckRequestSchema = z.strictObject(
  {
    kind: z.literal('claudeWorker.approval.check'),
    workerSessionId,
    /** Claude's `tool_name`, `tool_input` and `tool_use_id`, as the hook got them. */
    toolName: z.string().min(1).max(256),
    toolInput: canopyJsonValueSchemaWithin(
      WORKER_AGENT_CLAUDE_WORKER_TOOL_INPUT_MAX,
    ),
    toolUseId: optId,
  },
);

export const WorkerAgentHostActionRequestSchema = z.discriminatedUnion('kind', [
  WorkerAgentHelperPolicyCheckRequestSchema,
  WorkerAgentHelperRouteResolveRequestSchema,
  WorkerAgentHelperRouteReleaseRequestSchema,
  z.strictObject({ kind: z.literal('owner.app.isPackaged') }),
  z.strictObject({
    kind: z.literal('owner.wakeLock.acquire'),
    key: id,
    reason: z.string().min(1).max(256),
  }),
  z.strictObject({ kind: z.literal('owner.wakeLock.release'), key: id }),
  z.strictObject({
    kind: z.literal('owner.model.routing'),
    provider: ownerModelHarness,
    ...ownerModelReqBase,
  }),
  z.strictObject({
    kind: z.literal('owner.model.invocation'),
    harness: ownerModelHarness,
    ...ownerModelReqBase,
  }),
  WorkerAgentClaudeWorkerApprovalOpenRequestSchema,
  WorkerAgentClaudeWorkerApprovalCheckRequestSchema,
  z.strictObject({
    kind: z.literal('claudeWorker.approval.close'),
    workerSessionId,
  }),
]);
export type WorkerAgentHostActionRequest = z.output<
  typeof WorkerAgentHostActionRequestSchema
>;

/** One request the agent worker raises for its owner to settle. */
export const WorkerAgentHostRequestSchema = z.strictObject({
  requestId: id,
  /** When the worker withdraws the request. */
  deadlineAt: timestamp,
  request: WorkerAgentHostActionRequestSchema,
});
export type WorkerAgentHostRequest = z.output<
  typeof WorkerAgentHostRequestSchema
>;

/** A request the worker withdrew before the owner settled it. */
export const WorkerAgentHostWithdrawalSchema = z.strictObject({
  withdrawn: z.literal(true),
  requestId: id,
});
export type WorkerAgentHostWithdrawal = z.output<
  typeof WorkerAgentHostWithdrawalSchema
>;

/** One `worker.agent.hostRequests` item: a request, or its withdrawal. */
export const WorkerAgentHostRequestsItemSchema = z.union([
  WorkerAgentHostRequestSchema,
  WorkerAgentHostWithdrawalSchema,
]);
export type WorkerAgentHostRequestsItem = z.output<
  typeof WorkerAgentHostRequestsItemSchema
>;

export function isWorkerAgentHostWithdrawal(
  item: WorkerAgentHostRequestsItem,
): item is WorkerAgentHostWithdrawal {
  return 'withdrawn' in item;
}

const ENV_ENTRIES_MAX = 64;

/**
 * Why the owner will not hand a helper route to the agent worker: each of
 * these routes runs on the owner's loopback proxy env.
 */
export const WORKER_AGENT_HELPER_ROUTE_UNAVAILABLE_REASONS = [
  'accountProxyRouted',
  'modelGatewayRouted',
  'aiCreditsRouted',
] as const;
export type WorkerAgentHelperRouteUnavailableReason =
  (typeof WORKER_AGENT_HELPER_ROUTE_UNAVAILABLE_REASONS)[number];

/**
 * The reason a resolved helper route may not cross to the agent worker, or
 * `null` for a route that may (native subscription, Ollama, E2E mock).
 */
export function workerAgentHelperRouteUnavailableReason(route: {
  aiCreditsRouted: boolean;
  modelGatewayRouted?: boolean;
  accountProxyRouted?: boolean;
}): WorkerAgentHelperRouteUnavailableReason | null {
  if (route.accountProxyRouted === true) return 'accountProxyRouted';
  if (route.modelGatewayRouted === true) return 'modelGatewayRouted';
  if (route.aiCreditsRouted) return 'aiCreditsRouted';
  return null;
}

/** A resolved helper route; the lease holds its gateway routes. */
export const WorkerAgentHelperRouteLeaseSchema = z.strictObject({
  leaseId: id,
  harness: z.enum(['claude', 'codex']),
  providerType: z.enum(['claude', 'ollama', 'codex']),
  source: z.string().min(1).max(64),
  sdkModel: model.optional(),
  resolvedModel: model.optional(),
  /** Ollama or E2E-mock env for the helper's SDK; never proxy env. */
  envOverride: boundedRecord(
    z.record(z.string().min(1).max(128), z.string().max(4_096)),
    ENV_ENTRIES_MAX,
  ).optional(),
  /** The Codex provider block for a routed or local Codex helper. */
  codexConfig: boundedRecord(
    z.record(z.string().min(1).max(128), CanopyJsonValueSchema),
    ENV_ENTRIES_MAX,
  ).optional(),
  aiCreditsRouted: flag,
  modelGatewayRouted: flag.optional(),
  accountProxyRouted: flag.optional(),
});
export type WorkerAgentHelperRouteLease = z.output<
  typeof WorkerAgentHelperRouteLeaseSchema
>;

const ownerModelRoutingOverride = z.strictObject({
  provider: ownerModelHarness,
  model,
  modelGatewayRouted: flag,
  accountProxyRouted: flag,
});
export type WorkerAgentOwnerModelRoutingOverride = z.output<
  typeof ownerModelRoutingOverride
>;

const ownerModelInvocation = z.strictObject({
  source: z.string().min(1).max(64),
  harness: ownerModelHarness,
  runtimeModel: z.string().max(512),
  aiCreditsRouted: flag,
  modelGatewayRouted: flag,
  accountProxyRouted: flag,
});
export type WorkerAgentOwnerModelInvocation = z.output<
  typeof ownerModelInvocation
>;

export const WorkerAgentHostResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('policy'),
    blocked: flag,
  }),
  z.strictObject({
    status: z.literal('route'),
    route: WorkerAgentHelperRouteLeaseSchema,
  }),
  z.strictObject({
    /** `helper.route.resolve` only: the route stays with the owner. */
    status: z.literal('unavailable'),
    reason: z.enum(WORKER_AGENT_HELPER_ROUTE_UNAVAILABLE_REASONS),
  }),
  z.strictObject({ status: z.literal('released') }),
  z.strictObject({
    status: z.literal('packaged'),
    isPackaged: flag,
  }),
  z.strictObject({ status: z.literal('wakeLock.acquired') }),
  z.strictObject({ status: z.literal('wakeLock.released') }),
  z.strictObject({
    status: z.literal('model.routing'),
    override: ownerModelRoutingOverride.nullable(),
  }),
  z.strictObject({
    status: z.literal('model.invocation'),
    invocation: ownerModelInvocation,
  }),
  z.strictObject({ status: z.literal('claudeWorker.approval.opened') }),
  z.strictObject({
    /** The owner's decision on one tool call; anything but allow is a deny. */
    status: z.literal('claudeWorker.approval.decision'),
    decision: z.enum(['allow', 'deny']),
    message: message.optional(),
    /** The denial also stops the worker's turn. */
    stopTurn: z.literal(true).optional(),
  }),
  z.strictObject({ status: z.literal('claudeWorker.approval.closed') }),
  z.strictObject({
    status: z.literal('failure'),
    /** The owner's refusal, such as a model no billing source pays for. */
    message,
  }),
]);
export type WorkerAgentHostResult = z.output<
  typeof WorkerAgentHostResultSchema
>;

/**
 * Minor schema revisions the agent worker advertises. Revision 2 of
 * `worker.agent.hostRequests` admits `proxyFreeHelperRoutes`, so an owner
 * sends it only to a worker that advertises 2 (CAN-9909 QR-4). Revision 3
 * admits `claudeWorkerToolApprovals` (CAN-9909 B2), likewise.
 */
export const WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS = {
  'worker.agent.hostRequests': 3,
} as const;

export const WorkerAgentHostRequestsParamsSchema = z.strictObject({
  /** The stream doesn't resume; a new subscriber gets every pending request. */
  cursor: z.null().optional(),
  /**
   * Revision 2: this owner never hands over a proxy, gateway or AI Credits
   * route (it answers `unavailable`). The worker raises
   * `helper.route.resolve` only to an owner that says so, and refuses the
   * request itself for any other owner.
   */
  proxyFreeHelperRoutes: z.literal(true).optional(),
  /**
   * Revision 3: this owner answers Claude worker tool approvals on its
   * shared approval service. The worker raises `claudeWorker.approval.*`
   * only to an owner that says so, and denies the call itself for any
   * other owner (CAN-9909 B2).
   */
  claudeWorkerToolApprovals: z.literal(true).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const WorkerAgentHostRequestsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: z.null(),
});

export const WorkerAgentHostRequestRespondParamsSchema = z.strictObject({
  requestId: id,
  result: WorkerAgentHostResultSchema,
});

export const WorkerAgentHostRequestRespondResultSchema = z.strictObject({
  requestId: id,
  /** `already_settled` when the request settled first, or was withdrawn. */
  outcome: z.enum(['applied', 'already_settled']),
  settledAt: timestamp,
});
export type WorkerAgentHostRequestRespondResult = z.output<
  typeof WorkerAgentHostRequestRespondResultSchema
>;

export const WorkerAgentHostRequestErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_AGENT_HOST_REQUEST_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WorkerAgentHostRequestsEndSchema = CanopyStreamEndSchema.extend({
  error: WorkerAgentHostRequestErrorSchema.nullable(),
});

export const WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.hostRequest.respond': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_AGENT_GRANTS.host],
      params: WorkerAgentHostRequestRespondParamsSchema,
      result: WorkerAgentHostRequestRespondResultSchema,
      error: WorkerAgentHostRequestErrorSchema,
    }),
  });

export const WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('worker', {
    'worker.agent.hostRequests': defineCanopyStream({
      plane: 'worker',
      domain: 'agent',
      version: 3,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_AGENT_GRANTS.host],
      params: WorkerAgentHostRequestsParamsSchema,
      openResult: WorkerAgentHostRequestsOpenResultSchema,
      item: WorkerAgentHostRequestsItemSchema,
      end: WorkerAgentHostRequestsEndSchema,
      error: WorkerAgentHostRequestErrorSchema,
    }),
  });

/*
 * `worker.agent.helper.request` (CAN-9909 H, Ruling 19:45): the portable
 * structured helper request (CAN-4115). The owner sends the whole request as
 * plain data: prompts, output schema, model and the inputs it read from its
 * own preferences. The daemon checks policy and resolves the route back over
 * `worker.agent.hostRequests`, runs the helper on its agent host and answers
 * with usage and the JSON values the provider answered with; the owner's
 * result predicate picks among them. No env, credential, cwd or route
 * crosses: the daemon runs the helper report-only in its own data root.
 *
 * Only kinds in {@link HELPER_DAEMON_KINDS} are admitted. A listed kind runs
 * on the daemon, and the owner fails it typed when the daemon cannot. The one
 * exception is a route the daemon cannot run: an account proxy, model gateway
 * or AI Credits route, whose loopback env stays with the owner (QR-4). The
 * owner runs those in its own structured helper host and sends nothing, until
 * the daemon gets leased proxy routes. The list only grows, kind batch by
 * kind batch, until it holds every helper kind.
 */

/** Helper kinds the daemon runs, except on routes only main can run. Grows only. */
export const HELPER_DAEMON_KINDS = [
  'bot_avatar_generation',
  'bot_share_fix',
  'slack_relevance',
  'slack_agent_routing',
  'cron_generation',
  'automation_if_command_generation',
] as const satisfies readonly WorkerAgentHelperKind[];
export type HelperDaemonKind = (typeof HELPER_DAEMON_KINDS)[number];

/** The request shape this owner sends; a reader refuses any other. */
export const WORKER_AGENT_HELPER_REQUEST_VERSION = 1;
/** The longest prompt or output schema a request carries, as the host bounds it. */
export const WORKER_AGENT_HELPER_REQUEST_TEXT_MAX = 1_048_576;
/** At most this many answers come back, as the agent host bounds them. */
export const WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX = 4;

export const WORKER_AGENT_HELPER_REQUEST_ERROR_CODES = [
  /** The daemon composes no agent host, or the route has no helper runner. */
  'worker.agent.helperUnavailable',
  /** The stored organization model policy blocks the model. */
  'worker.agent.helperPolicyBlocked',
  /** The provider failed; never carries provider or error text. */
  WORKER_AGENT_HELPER_FAILED_CODE,
] as const;

const promptText = z.string().max(WORKER_AGENT_HELPER_REQUEST_TEXT_MAX);

export const WorkerAgentHelperRequestParamsSchema = z.strictObject({
  version: z.literal(WORKER_AGENT_HELPER_REQUEST_VERSION),
  kind: z.enum(HELPER_DAEMON_KINDS),
  label: z.string().min(1).max(128),
  /** The model the owner's preferences chose, before routing. */
  model: z.string().min(1).max(WORKER_AGENT_HELPER_MODEL_MAX),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  workspaceId: optId,
  workOwner: boundOwner,
  systemPrompt: promptText,
  userMessage: promptText.min(1),
  schema: boundedRecord(
    z.record(
      z.string().min(1).max(128),
      canopyJsonValueSchemaWithin(WORKER_AGENT_HELPER_REQUEST_TEXT_MAX),
    ),
    64,
  ),
  maxTurns: z.number().int().min(1).max(10),
  timeoutMs: z.number().int().min(1_000).max(600_000),
  localMemoryEnabled: flag,
  routing: WorkerAgentHelperRoutingSchema,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type WorkerAgentHelperRequestParams = z.output<
  typeof WorkerAgentHelperRequestParamsSchema
>;

export const WorkerAgentHelperRequestResultSchema = z.strictObject({
  kind: z.enum(HELPER_DAEMON_KINDS),
  /** What the provider answered, in the order the predicate should try. */
  candidates: z
    .array(canopyJsonValueSchemaWithin(WORKER_AGENT_HELPER_REQUEST_TEXT_MAX))
    .max(WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX),
  usage: WorkerAgentHelperUsageSchema,
});
export type WorkerAgentHelperRequestResult = z.output<
  typeof WorkerAgentHelperRequestResultSchema
>;

export const WorkerAgentHelperRequestErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_AGENT_HELPER_REQUEST_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.agent.helper.request': defineCanopyInstruction({
      plane: 'worker',
      domain: 'agent',
      version: 2,
      placement: 'target-selectable',
      // A model call is never replayed: a lost reply is a failed helper.
      idempotency: 'none',
      requiredGrants: [WORKER_AGENT_GRANTS.host],
      params: WorkerAgentHelperRequestParamsSchema,
      result: WorkerAgentHelperRequestResultSchema,
      error: WorkerAgentHelperRequestErrorSchema,
    }),
  });
