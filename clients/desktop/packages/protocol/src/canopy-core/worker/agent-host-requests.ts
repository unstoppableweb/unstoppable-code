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
import { utf8ByteLength } from '../core/ledger/text';
import { CoreApprovalPendingPresentationSchema } from '../core/approval/pending-operations';
import {
  CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
  CoreTerminalClaudePromptOriginSchema,
} from '../core/terminal/claude-hooks';
import { CLAUDE_HOOK_EVENT_NAMES } from './agent-claude-worker';
import {
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_HELPER_FAILED_CODE,
  WORKER_AGENT_HELPER_MODEL_MAX,
  isBotHelperKind,
  type BotHelperKind,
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
 *   never an encryption key. Proxy routes require a single-use ticket
 *   and a validated loopback configuration.
 * - `helper.route.waitForQuota` waits for the account bound to a live lease.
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
 *   opt in, no answer, or a timeout is a denial. The daemon's Claude worker
 *   runner raises them; once a session's owner is gone, the daemon denies
 *   its calls itself (CAN-10779).
 * - `owner.turnCredential.attest` / `owner.turnCredential.release`
 *   (CAN-6995 native_auth option A): the daemon asks the owner to vouch for
 *   one chat turn launch attempt's credential, bound to its attempt,
 *   admission generation, chat scope, provider and route. The owner stays
 *   the credential custodian: the answer carries a single-use attestation
 *   id and, for a route only the owner can reach, a turn-scoped loopback
 *   lease in the helper broker shape (never a key or token). The daemon
 *   releases it when the streaming turn ends; the owner drops every
 *   attestation and lease when the daemon's subscription ends.
 * - `owner.model.default` (CAN-6995 G2-b): the model a chat turn that names
 *   none runs on. The owner resolves its lane-aware default for the chat's
 *   workspace and provider, as its own model-less send does (AI Credits,
 *   gateway and account routing stay with the owner), and answers the model
 *   and the provider it runs on, or none. The daemon never falls back to a
 *   static default: no answer launches nothing.
 * Only the owner holds `worker.agent.host`; interface callers never reach
 * these operations.
 */

export const WORKER_AGENT_HOST_REQUEST_KINDS = [
  'helper.policy.check',
  'helper.route.resolve',
  'helper.route.release',
  'helper.route.waitForQuota',
  'owner.app.isPackaged',
  'owner.wakeLock.acquire',
  'owner.wakeLock.release',
  'owner.model.routing',
  'owner.model.invocation',
  'claudeWorker.approval.open',
  'claudeWorker.approval.check',
  'claudeWorker.approval.close',
  'owner.turnCredential.attest',
  'owner.turnCredential.release',
  'owner.model.default',
  'claudeTerminal.launch.credentials',
  'claudeTerminal.approval.card',
  'claudeTerminal.codeGraph.context',
  'claudeTerminal.prompt.facts',
  'claudeTerminal.botMode.check',
  'claudeTerminal.hook.observed',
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

// A one-use reference to an invocation already selected by the desktop owner.
// It confers no authority to choose a proxy endpoint or a provider config.
export function isLeasedHelperKind(
  kind: string,
): kind is
  | 'cron_generation'
  | 'automation_if_command_generation'
  | 'pr_split_planning'
  | BotHelperKind {
  return (
    kind === 'cron_generation' ||
    kind === 'automation_if_command_generation' ||
    kind === 'pr_split_planning' ||
    isBotHelperKind(kind)
  );
}

export const WorkerAgentHelperRoutingSchema = z.strictObject({
  /** One-use reference, never a provider credential or caller-selected URL. */
  proxyTicket: z.uuid().optional(),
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

/*
 * Turn credential attestations (CAN-6995 native_auth option A). The binding
 * is what the daemon read for the attempt; the owner refuses one that does
 * not match its own view, and echoes it on the attestation, which the
 * daemon accepts once and only on an exact match.
 */

/** The billing routes a chat turn runs on, as the daemon and owner read them. */
export const WORKER_AGENT_TURN_CREDENTIAL_ROUTES = [
  'native',
  'apiKey',
  'accountProxy',
  'modelGateway',
  'aiCredits',
] as const;
export type WorkerAgentTurnCredentialRoute =
  (typeof WORKER_AGENT_TURN_CREDENTIAL_ROUTES)[number];

/** At most this many turn credential attestations are live on an owner. */
export const WORKER_AGENT_TURN_CREDENTIALS_MAX = 64;

export const WorkerAgentTurnCredentialBindingSchema = z.strictObject({
  attemptRef: id,
  admissionGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  scope: z.strictObject({
    workspaceId: id,
    worktreeId: id,
    chatId: id,
  }),
  provider: ownerModelHarness,
  route: z.enum(WORKER_AGENT_TURN_CREDENTIAL_ROUTES),
});
export type WorkerAgentTurnCredentialBinding = z.output<
  typeof WorkerAgentTurnCredentialBindingSchema
>;

export const WorkerAgentTurnCredentialAttestRequestSchema = z.strictObject({
  kind: z.literal('owner.turnCredential.attest'),
  binding: WorkerAgentTurnCredentialBindingSchema,
  /** The model the turn asked for; a routing input, not part of the binding. */
  model: model.optional(),
});

/**
 * The model default a chat turn that names no model runs on (CAN-6995 G2-b).
 * The owner reads the chat's lane (chat or worktree) from the workspace,
 * as its own send does.
 */
export const WorkerAgentModelDefaultRequestSchema = z.strictObject({
  kind: z.literal('owner.model.default'),
  workspaceId: id,
  provider: ownerModelHarness,
});

/*
 * CAN-9905: a daemon-owned Claude terminal session's requests to the desktop
 * owner (revision 6, `claudeTerminalHooks`). The daemon raises them only to
 * an owner that opted in, and fails closed for any other owner.
 * - `claudeTerminal.launch.credentials`: the per-launch route token, once per
 *   launch. The owner answers only for a launch it started and has not yet
 *   answered (it vouches for that launch); the daemon holds the token in
 *   memory, puts it only into that CLI's environment, and never writes or
 *   logs it. No answer: no launch.
 * - `claudeTerminal.approval.card`: a tool call the daemon's own rules left
 *   to the person. The owner only shows the card and returns the click; it
 *   evaluates no policy. No answer: deny.
 * - `claudeTerminal.codeGraph.context` and the Ledger hint in
 *   `claudeTerminal.prompt.facts`: read-only advisory text. The daemon
 *   decides; no answer: no hint.
 * - `claudeTerminal.prompt.facts` also says whether Bot modes govern the
 *   turn (the Bot modes shell switch, which main keeps). No answer: they do.
 * - `claudeTerminal.botMode.check`: Bot modes stay main's (CAN-10155), so a
 *   governed turn's tool call asks main's Bot mode gate; its refusal text,
 *   or null to proceed. Raised only for a governed turn. No answer: deny.
 * - `claudeTerminal.hook.observed`: a hook the daemon answered, for the
 *   owner's presentation (the window's terminal state, transcript import,
 *   turn diffs, plan file sync, watchers and audit).
 */
const claudeTerminalScope = {
  sessionKey: id,
  projectId: id,
  worktreeId: id,
  chatId: id,
};

export const WorkerAgentClaudeTerminalCredentialsRequestSchema = z.strictObject(
  {
    kind: z.literal('claudeTerminal.launch.credentials'),
    ...claudeTerminalScope,
    launchId: id,
  },
);

/**
 * A rule target as the desktop host keeps it (`ApprovalRuleTarget`): the
 * card's Always options. Local to the desktop peer, so a file rule names its
 * host path.
 */
export const WorkerAgentClaudeTerminalRuleTargetSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('command'),
      pattern: z.string().min(1).max(4_096),
    }),
    z.strictObject({
      kind: z.literal('file-write'),
      path: z.string().min(1).max(4_096),
    }),
    z.strictObject({
      kind: z.literal('mcp'),
      server: z.string().min(1).max(256),
      tool: z.string().min(1).max(256).optional(),
    }),
    z.strictObject({
      kind: z.literal('network'),
      host: z.string().min(1).max(253),
    }),
    z.strictObject({
      kind: z.literal('tool'),
      toolName: z.string().min(1).max(256),
    }),
  ],
);

/** The person's click on a card: `ApprovalPromptDecision`'s card fields. */
export const WorkerAgentClaudeTerminalCardDecisionSchema = z.strictObject({
  behavior: z.enum(['allow', 'deny']),
  scope: z.enum(['once', 'session', 'project', 'global']),
  target: WorkerAgentClaudeTerminalRuleTargetSchema.optional(),
  message: z.string().max(4_096).optional(),
  stopTurn: z.literal(true).optional(),
});

export const WorkerAgentClaudeTerminalApprovalCardRequestSchema =
  z.strictObject({
    kind: z.literal('claudeTerminal.approval.card'),
    sessionKey: id,
    /** The card (its suggested target is `suggestedTarget` below). */
    presentation: CoreApprovalPendingPresentationSchema.omit({
      suggestedTarget: true,
    }),
    suggestedTarget: WorkerAgentClaudeTerminalRuleTargetSchema.optional(),
  });

/** Most characters of advisory hook context the owner returns. */
export const WORKER_AGENT_CLAUDE_TERMINAL_ADVISORY_MAX = 65_536;

export const WorkerAgentClaudeTerminalCodeGraphRequestSchema = z.strictObject({
  kind: z.literal('claudeTerminal.codeGraph.context'),
  ...claudeTerminalScope,
  hookEventName: z.enum(['PreToolUse', 'SubagentStart']),
  toolName: z.string().min(1).max(256).optional(),
  toolInput: canopyJsonValueSchemaWithin(
    WORKER_AGENT_CLAUDE_WORKER_TOOL_INPUT_MAX,
  ).optional(),
});

export const WorkerAgentClaudeTerminalPromptFactsRequestSchema = z.strictObject(
  {
    kind: z.literal('claudeTerminal.prompt.facts'),
    ...claudeTerminalScope,
  },
);

export const WorkerAgentClaudeTerminalBotModeCheckRequestSchema =
  z.strictObject({
    kind: z.literal('claudeTerminal.botMode.check'),
    ...claudeTerminalScope,
    toolName: z.string().min(1).max(256),
    toolInput: canopyJsonValueSchemaWithin(
      WORKER_AGENT_CLAUDE_WORKER_TOOL_INPUT_MAX,
    ),
    toolUseId: optId,
  });

export const WorkerAgentClaudeTerminalHookObservedRequestSchema =
  z.strictObject({
    kind: z.literal('claudeTerminal.hook.observed'),
    ...claudeTerminalScope,
    hookEventName: z.enum(CLAUDE_HOOK_EVENT_NAMES),
    hookPayload: canopyJsonValueSchemaWithin(
      CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
    ),
    origin: CoreTerminalClaudePromptOriginSchema.optional(),
    /** When the daemon received the hook (epoch ms). */
    receivedAt: z.number().int().min(0),
  });

export const WorkerAgentHostActionRequestSchema = z.discriminatedUnion('kind', [
  WorkerAgentHelperPolicyCheckRequestSchema,
  WorkerAgentHelperRouteResolveRequestSchema,
  WorkerAgentHelperRouteReleaseRequestSchema,
  z.strictObject({
    kind: z.literal('helper.route.waitForQuota'),
    leaseId: z.uuid(),
  }),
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
  WorkerAgentTurnCredentialAttestRequestSchema,
  z.strictObject({
    kind: z.literal('owner.turnCredential.release'),
    attestationId: z.uuid(),
  }),
  WorkerAgentModelDefaultRequestSchema,
  WorkerAgentClaudeTerminalCredentialsRequestSchema,
  WorkerAgentClaudeTerminalApprovalCardRequestSchema,
  WorkerAgentClaudeTerminalCodeGraphRequestSchema,
  WorkerAgentClaudeTerminalPromptFactsRequestSchema,
  WorkerAgentClaudeTerminalBotModeCheckRequestSchema,
  WorkerAgentClaudeTerminalHookObservedRequestSchema,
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
  /** Proxy overrides require a matching ticket and the narrow shape below. */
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

// The upstream credential stays behind the desktop broker. Validate both
// before replying and at redemption, independently of the general route
// schema (which also carries arbitrary local model and E2E settings).
const brokerUrl = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/codex-gateway\/[a-f0-9]{48}$/)
  .refine((value) => Number(value.split(':')[2]?.split('/')[0]) <= 65535);
const attributionName = z.enum([
  'x-canopy-model-library-protocol',
  'x-canopy-workspace',
  'x-canopy-worktree',
  'x-canopy-work-owner',
  'x-canopy-org-project',
]);
const attributionValue = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/);
const sideModel = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\r\n\0]+$/)
  .optional();
const brokerEnv = z.strictObject({
  ANTHROPIC_BASE_URL: brokerUrl,
  ANTHROPIC_AUTH_TOKEN: z.literal('canopy-loopback-broker'),
  ANTHROPIC_API_KEY: z.literal(''),
  ANTHROPIC_CUSTOM_HEADERS: z
    .string()
    .max(4096)
    .refine((value) =>
      value.split('\n').every((line) => {
        const [name, content, ...extra] = line.split(': ');
        return (
          !extra.length &&
          attributionName.safeParse(name).success &&
          attributionValue.safeParse(content).success
        );
      }),
    )
    .optional(),
  CLAUDE_CODE_USE_BEDROCK: z.literal('').optional(),
  CLAUDE_CODE_USE_VERTEX: z.literal('').optional(),
  CLAUDE_CODE_INLINE_TOOLS: z.literal('false').optional(),
  CLAUDE_CODE_SUBAGENT_MODEL_FORCE: z.literal('1').optional(),
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: z.literal('1').optional(),
  DISABLE_PROMPT_CACHING: z.literal('1').optional(),
  ANTHROPIC_DEFAULT_HAIKU_MODEL: sideModel,
  ANTHROPIC_DEFAULT_SONNET_MODEL: sideModel,
  ANTHROPIC_DEFAULT_OPUS_MODEL: sideModel,
  ANTHROPIC_SMALL_FAST_MODEL: sideModel,
  CLAUDE_CODE_SUBAGENT_MODEL: sideModel,
});
const providerId = z.enum([
  'canopy_account_proxy',
  'canopy_org_gateway',
  'canopy_ai_credits',
]);
const brokerConfig = z.strictObject({
  model_provider: providerId,
  model: model.optional(),
  model_providers: z.partialRecord(
    providerId,
    z.strictObject({
      name: z.string().min(1).max(128),
      base_url: brokerUrl,
      wire_api: z.literal('responses'),
      requires_openai_auth: z.literal(false),
      http_headers: z
        .partialRecord(attributionName, attributionValue)
        .optional(),
    }),
  ),
});

export function isWorkerHelperProxyLease(
  route: WorkerAgentHelperRouteLease,
): boolean {
  const account = route.accountProxyRouted === true;
  if (
    account === route.aiCreditsRouted ||
    (account && route.modelGatewayRouted)
  )
    return false;
  if (route.harness === 'claude')
    return (
      route.providerType === 'claude' &&
      !route.codexConfig &&
      brokerEnv.safeParse(route.envOverride).success
    );
  if (route.providerType !== 'codex' || route.envOverride) return false;
  const parsed = brokerConfig.safeParse(route.codexConfig);
  if (!parsed.success) return false;
  const expected = account
    ? 'canopy_account_proxy'
    : route.modelGatewayRouted
      ? 'canopy_org_gateway'
      : 'canopy_ai_credits';
  return (
    parsed.data.model_provider === expected &&
    Object.keys(parsed.data.model_providers).length === 1 &&
    !!parsed.data.model_providers[expected] &&
    parsed.data.model === (account ? undefined : route.sdkModel)
  );
}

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

/**
 * A turn-scoped loopback lease: the helper broker's env or Codex block (a
 * loopback URL and fixed sentinel, never an upstream credential), or the
 * E2E mock transport of a test-only profile.
 */
export const WorkerAgentTurnCredentialLeaseSchema = z.strictObject({
  leaseId: z.uuid(),
  envOverride: WorkerAgentHelperRouteLeaseSchema.shape.envOverride,
  codexConfig: WorkerAgentHelperRouteLeaseSchema.shape.codexConfig,
});
export type WorkerAgentTurnCredentialLease = z.output<
  typeof WorkerAgentTurnCredentialLeaseSchema
>;

export const WorkerAgentTurnCredentialAttestationSchema = z.strictObject({
  /** Single use: the daemon accepts each id once. */
  attestationId: z.uuid(),
  binding: WorkerAgentTurnCredentialBindingSchema,
  /** `test`: a test-only profile (E2E builds only), never a user's account. */
  profile: z.enum(['default', 'test']),
  /** Required for every route but `native`; optional for a test profile. */
  lease: WorkerAgentTurnCredentialLeaseSchema.optional(),
});
export type WorkerAgentTurnCredentialAttestation = z.output<
  typeof WorkerAgentTurnCredentialAttestationSchema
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
  z.strictObject({ status: z.literal('quota.ready') }),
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
    status: z.literal('turnCredential.attested'),
    attestation: WorkerAgentTurnCredentialAttestationSchema,
  }),
  z.strictObject({ status: z.literal('turnCredential.released') }),
  z.strictObject({
    status: z.literal('model.default'),
    /**
     * `null`: the owner has no dispatchable default for this lane and
     * provider (its `NoDispatchableModelError`), so the turn does not run.
     */
    selection: z
      .strictObject({
        model,
        /** The provider the model runs on; a lane may substitute another. */
        provider: ownerModelHarness,
      })
      .nullable(),
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.launch.credentials'),
    /** The per-launch route token. Never logged, persisted or echoed. */
    token: z.string().min(32).max(256),
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.approval.answer'),
    /** The person's click; null when the card ended unanswered (a deny). */
    decision: WorkerAgentClaudeTerminalCardDecisionSchema.nullable(),
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.codeGraph.facts'),
    /** Steering text for this call, or null when Code Graph has none. */
    context: z
      .string()
      .max(WORKER_AGENT_CLAUDE_TERMINAL_ADVISORY_MAX)
      .nullable(),
    /** The turn's orientation is current, so steering is not needed. */
    orientationCurrent: flag,
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.prompt.facts'),
    /** The Ledger's assignment hint for the prompt, or null. */
    ledgerHint: z
      .string()
      .max(WORKER_AGENT_CLAUDE_TERMINAL_ADVISORY_MAX)
      .nullable(),
    /** Bot modes check this turn's tool calls (main's Bot modes switch). */
    botModesGovern: flag,
  }),
  z.strictObject({
    status: z.literal('claudeTerminal.botMode.verdict'),
    /** Main's Bot mode refusal text, or null to proceed. */
    refusal: z.string().min(1).max(4_096).nullable(),
  }),
  z.strictObject({ status: z.literal('claudeTerminal.hook.projected') }),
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
 * admits `claudeWorkerToolApprovals` (CAN-9909 B2), likewise. Revision 4
 * admits `turnCredentialAttestations` (CAN-6995 native_auth option A).
 * Revision 5 admits `modelDefaults` (CAN-6995 G2-b). Revision 6 admits
 * `claudeTerminalHooks` (CAN-9905).
 */
export const WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS = {
  'worker.agent.hostRequests': 6,
} as const;

export const WorkerAgentHostRequestsParamsSchema = z.strictObject({
  /** The stream doesn't resume; a new subscriber gets every pending request. */
  cursor: z.null().optional(),
  /**
   * Revision 2 requires refusal of unticketed proxy routes. The worker raises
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
  /**
   * Revision 4: this owner vouches for chat turn credentials per launch
   * attempt and leases turn-scoped loopback routes. The worker raises
   * `owner.turnCredential.*` only to an owner that says so; for any other
   * owner the attestation fails, so the launch refuses `native_auth`.
   */
  turnCredentialAttestations: z.literal(true).optional(),
  /**
   * Revision 5: this owner answers `owner.model.default`, the model a chat
   * turn that names none runs on. For any other owner the worker fails the
   * request itself, so a model-less launch is refused.
   */
  modelDefaults: z.literal(true).optional(),
  /**
   * Revision 6: this owner answers daemon-owned Claude terminal sessions'
   * `claudeTerminal.*` requests (CAN-9905). The daemon opens such a session
   * only while an owner that says so is subscribed, and fails closed
   * otherwise.
   */
  claudeTerminalHooks: z.literal(true).optional(),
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
      version: 2,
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
      // 5 (CAN-6995): the `owner.turnCredential.*` request kinds (native_auth
      // option A) and `owner.model.default` (G2-b: main's default model for
      // a daemon turn that names none), whole new item options a version 4
      // reader rejects (an option, unlike an enum value, can't be
      // served-revision-gated). Both ship in version 5, unreleased; they
      // reach only an owner that opened with revision 4 and 5 respectively.
      // 6 (CAN-9905, daemon-owned Claude terminal sessions): the
      // `claudeTerminal.*` request kinds, new item options a version 5 reader
      // rejects. They reach only an owner that opened with revision 6.
      version: 6,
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
 * Only kinds in {@link HELPER_DAEMON_KINDS} are admitted. The generators,
 * Split PR and the three window-scoped Bot helpers can lease the owner's loopback proxy
 * on this connection. Other kinds keep their existing route restrictions.
 */

/** Helper kinds the daemon runs, except on routes only main can run. Grows only. */
export const HELPER_DAEMON_KINDS = [
  'bot_avatar_generation',
  'bot_share_fix',
  'slack_relevance',
  'slack_agent_routing',
  'cron_generation',
  'automation_if_command_generation',
  'pr_split_planning',
  'bot_job_suggestion',
  'gmail_trigger_poll',
] as const satisfies readonly WorkerAgentHelperKind[];
export type HelperDaemonKind = (typeof HELPER_DAEMON_KINDS)[number];

/** The request shape this owner sends; a reader refuses any other. */
export const WORKER_AGENT_HELPER_REQUEST_VERSION = 1;
/** The longest prompt or output schema a request carries, as the host bounds it. */
export const WORKER_AGENT_HELPER_REQUEST_TEXT_MAX = 1_048_576;
/** At most this many answers come back, as the agent host bounds them. */
export const WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX = 4;
/** At most this many connector-read deny entries cross on one request. */
export const WORKER_AGENT_HELPER_CONNECTOR_READ_DISALLOWED_TOOLS_MAX = 500;
/** At most this many raw SDK events a connector-read reply carries. */
export const WORKER_AGENT_HELPER_CONNECTOR_READ_EVENTS_MAX = 256;
/** The largest single raw event (UTF-8 JSON) a connector-read reply carries. */
export const WORKER_AGENT_HELPER_CONNECTOR_READ_EVENT_BYTES_MAX = 6_291_456;
/** The total UTF-8 JSON bytes across all events in one connector-read reply. */
export const WORKER_AGENT_HELPER_CONNECTOR_READ_TOTAL_BYTES_MAX = 7_340_032;

/**
 * The connector tools each connector-read helper kind is permitted to call.
 * Enforced on the wire so the semantic owner pins each kind to its read-only
 * tool contract.
 */
export const WORKER_AGENT_HELPER_CONNECTOR_READ_ALLOWED_TOOLS: Readonly<
  Record<'gmail_trigger_poll', readonly string[]>
> = {
  gmail_trigger_poll: ['mcp__claude_ai_Gmail__search_threads'],
};

/** Why a connector-read helper stopped at init before calling its tool. */
export const WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES = [
  'permission_mode',
  'api_key',
  'tool_missing',
  'no_init',
] as const;
export type WorkerAgentHelperConnectorReadUnavailableStatus =
  (typeof WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES)[number];

export const WORKER_AGENT_HELPER_REQUEST_ERROR_CODES = [
  /** The daemon composes no agent host, or the route has no helper runner. */
  'worker.agent.helperUnavailable',
  /** The stored organization model policy blocks the model. */
  'worker.agent.helperPolicyBlocked',
  /** The connector read requires the person's own native Claude sign-in. */
  'worker.agent.helperConnectorReadRoute',
  /** The provider failed; never carries provider or error text. */
  WORKER_AGENT_HELPER_FAILED_CODE,
] as const;

const promptText = z.string().max(WORKER_AGENT_HELPER_REQUEST_TEXT_MAX);
const CONNECTOR_TOOL_NAME = /^mcp__[A-Za-z0-9_-]+$/;
const connectorToolName = z.string().min(1).max(256).regex(CONNECTOR_TOOL_NAME);

/** `mcp__<server>` for `mcp__<server>__<tool>`, or null. */
function connectorServerRule(name: string): string | null {
  const end = name.indexOf('__', 'mcp__'.length);
  return name.startsWith('mcp__') && end > 'mcp__'.length
    ? name.slice(0, end)
    : null;
}

/**
 * Reconciled Cloud custody binding carried from desktop main to core-daemon
 * for connector-read helper requests (CAN-9909). Both live Cloud authority
 * and matching custody are mandatory at runtime. The desktop admission
 * expires independently of the daemon credential, even on a same-key edit:
 * - `signed_out`: positively confirmed empty/inactive custody on this daemon.
 * - `signed_in`: exact `routeIdentity` and `credentialGeneration` matching the
 *   daemon's live verified Cloud account record.
 */
export const WorkerAgentHelperConnectorReadCustodySchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('signed_out'),
      admissionEpoch: z.uuid(),
      admissionGeneration: z.number().int().positive(),
    }),
    z.strictObject({
      kind: z.literal('signed_in'),
      admissionEpoch: z.uuid(),
      admissionGeneration: z.number().int().positive(),
      routeIdentity: z.string().min(1).max(256),
      credentialGeneration: z.number().int().min(1),
    }),
  ],
);
export type WorkerAgentHelperConnectorReadCustody = z.output<
  typeof WorkerAgentHelperConnectorReadCustodySchema
>;

export const WorkerAgentHelperConnectorReadParamsSchema = z
  .strictObject({
    /** `mcp__<server>__<tool>`, exactly as the init event lists it. */
    tool: connectorToolName,
    /** Other connector tools and `mcp__<server>` rules kept out of context. */
    disallowedTools: z
      .array(connectorToolName)
      .max(WORKER_AGENT_HELPER_CONNECTOR_READ_DISALLOWED_TOOLS_MAX),
    /** Expected reconciled Cloud custody state on this daemon (required at runtime). */
    custody: WorkerAgentHelperConnectorReadCustodySchema.optional(),
  })
  .superRefine((read, ctx) => {
    const ownServer = connectorServerRule(read.tool)?.toLowerCase();
    if (ownServer === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['tool'],
        message: 'A connector read names one connector tool.',
      });
      return;
    }
    const ownTool = read.tool.toLowerCase();
    for (let i = 0; i < read.disallowedTools.length; i++) {
      const entry = read.disallowedTools[i];
      if (entry === undefined) continue;
      const lower = entry.toLowerCase();
      if (lower === ownTool || lower === ownServer) {
        ctx.addIssue({
          code: 'custom',
          path: ['disallowedTools', i],
          message: 'A connector read cannot disallow its own tool.',
        });
      }
    }
  });
export type WorkerAgentHelperConnectorReadParams = z.output<
  typeof WorkerAgentHelperConnectorReadParamsSchema
>;

export const WorkerAgentHelperConnectorReadResultSchema = z
  .strictObject({
    /** Raw SDK events captured in order; bounded in count and total bytes. */
    events: z
      .array(
        canopyJsonValueSchemaWithin(
          WORKER_AGENT_HELPER_CONNECTOR_READ_EVENT_BYTES_MAX,
        ),
      )
      .max(WORKER_AGENT_HELPER_CONNECTOR_READ_EVENTS_MAX),
    /**
     * How the connector read ended once started: `ok` completed normally
     * (including ending at max turns), `unavailable` stopped at init with
     * `unavailableStatus`, `failed` hit a provider/stream error or host
     * deadline after start, `overflow` hit the bounded raw-event capture cap.
     */
    status: z.enum(['ok', 'unavailable', 'failed', 'overflow']),
    unavailableStatus: z
      .enum(WORKER_AGENT_HELPER_CONNECTOR_READ_UNAVAILABLE_STATUSES)
      .optional(),
  })
  .superRefine((result, ctx) => {
    if (
      result.status === 'unavailable' &&
      result.unavailableStatus === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['unavailableStatus'],
        message: 'An unavailable connector read must name its init status.',
      });
    } else if (
      result.status !== 'unavailable' &&
      result.unavailableStatus !== undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['unavailableStatus'],
        message:
          'Only an unavailable connector read carries unavailableStatus.',
      });
    }
    let totalBytes = 0;
    for (const event of result.events) {
      try {
        const serialized = JSON.stringify(event);
        totalBytes += utf8ByteLength(serialized);
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['events'],
          message: 'Connector read events must be JSON-serializable.',
        });
        return;
      }
      if (totalBytes > WORKER_AGENT_HELPER_CONNECTOR_READ_TOTAL_BYTES_MAX) {
        ctx.addIssue({
          code: 'custom',
          path: ['events'],
          message: 'Connector read events exceed the total byte limit.',
        });
        return;
      }
    }
  });
export type WorkerAgentHelperConnectorReadResult = z.output<
  typeof WorkerAgentHelperConnectorReadResultSchema
>;

export const WorkerAgentHelperRequestParamsSchema = z
  .strictObject({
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
    /** Required for connector-read kinds (`gmail_trigger_poll`), refused for others. */
    connectorRead: WorkerAgentHelperConnectorReadParamsSchema.optional(),
    _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
  })
  .superRefine((params, ctx) => {
    if (
      params.routing.proxyTicket &&
      (!isLeasedHelperKind(params.kind) || params.routing.onDeviceOnly)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['routing', 'proxyTicket'],
        message: 'This helper cannot use a proxy ticket.',
      });
    }
    const isConnectorRead = params.kind === 'gmail_trigger_poll';
    if (isConnectorRead !== (params.connectorRead !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['connectorRead'],
        message: isConnectorRead
          ? 'A connector-read helper kind requires connectorRead.'
          : 'Only a connector-read helper kind may carry connectorRead.',
      });
      return;
    }
    if (
      params.kind === 'gmail_trigger_poll' &&
      params.connectorRead !== undefined
    ) {
      if (
        !WORKER_AGENT_HELPER_CONNECTOR_READ_ALLOWED_TOOLS[params.kind].includes(
          params.connectorRead.tool,
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['connectorRead', 'tool'],
          message:
            'This helper kind does not permit the requested connector tool.',
        });
      }
      const allowedMaxTurns =
        params.connectorRead.disallowedTools.length === 0 ? 2 : 1;
      if (params.maxTurns > allowedMaxTurns) {
        ctx.addIssue({
          code: 'custom',
          path: ['maxTurns'],
          message:
            'A Gmail trigger poll allows at most 1 turn with a deny list or 2 turns without one.',
        });
      }
    }
  });
export type WorkerAgentHelperRequestParams = z.output<
  typeof WorkerAgentHelperRequestParamsSchema
>;

export const WorkerAgentHelperRequestResultSchema = z
  .strictObject({
    kind: z.enum(HELPER_DAEMON_KINDS),
    /** What the provider answered, in the order the predicate should try. */
    candidates: z
      .array(canopyJsonValueSchemaWithin(WORKER_AGENT_HELPER_REQUEST_TEXT_MAX))
      .max(WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX),
    usage: WorkerAgentHelperUsageSchema,
    /** Present for connector-read kinds (`gmail_trigger_poll`) only. */
    connectorRead: WorkerAgentHelperConnectorReadResultSchema.optional(),
  })
  .superRefine((result, ctx) => {
    const isConnectorRead = result.kind === 'gmail_trigger_poll';
    if (isConnectorRead !== (result.connectorRead !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['connectorRead'],
        message: isConnectorRead
          ? 'A connector-read helper result requires connectorRead.'
          : 'Only a connector-read helper result may carry connectorRead.',
      });
    }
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
      // 4 (CAN-10625): the `bot_job_suggestion` kind, which a version 3
      // reader rejects.
      // 5 (CAN-9909): the `gmail_trigger_poll` connector-read kind, custody
      // binding, and bounded raw-event result.
      // 6: one-use owner proxy tickets for generators and Split PR.
      // 7 (CAN-9910): New Bot job suggestions redeem the same tickets, which
      // a version 6 reader refuses.
      // 8 (CAN-9909): Bot avatar generation and share fixes can redeem tickets.
      version: 8,
      placement: 'target-selectable',
      // A model call is never replayed: a lost reply is a failed helper.
      idempotency: 'none',
      requiredGrants: [WORKER_AGENT_GRANTS.host],
      params: WorkerAgentHelperRequestParamsSchema,
      result: WorkerAgentHelperRequestResultSchema,
      error: WorkerAgentHelperRequestErrorSchema,
    }),
  });
