// ---------------------------------------------------------------------------
// Thin server-only wrapper over the agentic-core public REST API (Cloud POC).
//
// Deliberately a flat bag of typed methods with zero domain logic: one
// implicit backend, cursor-resumable streaming, errors passed through as
// CoreApiError. Kept facade-shaped so it can later slide behind the
// desktop-core-daemon protocol seam (docs/planning/2026-07-31-desktop-core-daemon)
// without callers changing — but no protocol ceremony now.
//
// Public-route auth is Kong key-auth (`Authorization: Bearer <raw>`); Core
// itself trusts the network layer. The exact cluster-local Service skips that
// edge credential. Requests reject unknown body fields (400), so bodies here
// stay exactly on the DTOs. SSE responses are returned raw for byte-proxying.
//
// Response bodies are not trusted: everything with a wire contract goes through
// `@/lib/cloud/core-wire` and reaches callers as an internal model, so a core
// serialization change surfaces here as a `CoreApiError` instead of as
// undefined-shaped data three layers down.
// ---------------------------------------------------------------------------

import { AGENT_CONVERSATION_TASKS_CAPABILITY } from '@canopy/protocol/cloud-session';
import {
  parseCoreSessionTerminalSession,
  parseCoreSessionTerminalKeepalive,
  parseCoreSessionTerminal,
  parseCoreSessionTerminalCreated,
  parseCoreSessionTerminalList,
  parseCoreSessionTerminalAttach,
  parseCoreAgentConversationReadiness,
  parseCoreWorkspaceFile,
  parseCoreWorkspaceFilePage,
  parseCoreWorkspaceFilesRepair,
  parseCoreBillingProfiles,
  parseCoreMessage,
  parseCoreMissingCapabilityBlobs,
  parseCoreProject,
  parseCoreProjectSourceRepositories,
  parseCoreGitChanges,
  parseCoreGitChangeSet,
  parseCoreGitDiff,
  parseCoreGitOperation,
  parseCoreGitStatus,
  parseCoreSandbox,
  parseCoreSandboxArchiveFence,
  parseCoreSandboxCommand,
  parseCoreSandboxDetail,
  parseCoreSandboxList,
  parseCoreSandboxMembershipOperation,
  parseCoreSandboxStopRequested,
  parseCoreSandboxTeardown,
  parseCoreSandboxTemplate,
  parseCoreSandboxTemplateCommands,
  parseCoreSandboxTemplateDetail,
  parseCoreSandboxTemplateMount,
  parseCoreSandboxTemplates,
  parseCoreSandboxUsageList,
  parseCoreSessionCancellation,
  parseCoreSessionDetail,
  parseCoreSessionAttachment,
  parseCoreSessionDeliverable,
  parseCoreSessionEvents,
  parseCoreSessionFileContent,
  parseCoreSessionFileListing,
  parseCoreSessionFileIndex,
  parseCoreSessionFileSearchPage,
  parseCoreSessionFileWriteResult,
  parseCoreSessionPathMutationResult,
  parseCoreTerminalTranscriptTail,
  type CloudCoreAgentConversationReadiness,
  type CoreSessionFileSearchPage,
  type CoreSessionFileSearchRequest,
  type CloudCoreBillingProfile,
  type CloudCoreMessage,
  type CloudCoreProject,
  type CloudCoreProjectSourceRepository,
  type CloudCoreSandbox,
  type CloudCoreSandboxArchiveFence,
  type CloudCoreSandboxCommand,
  type CloudCoreSandboxDetail,
  type CloudCoreSandboxMembershipOperation,
  type CloudCoreSandboxStopRequested,
  type CloudCoreSandboxTeardown,
  type CloudCoreSandboxTemplate,
  type CloudCoreSandboxTemplateCommand,
  type CloudCoreSandboxTemplateDetail,
  type CloudCoreSandboxTemplateMount,
  type CloudCoreSandboxUsage,
  type CloudCoreSessionCancellation,
  type CloudCoreSessionDetail,
  type CloudCoreSessionEventPage,
  type CloudCoreTerminalTranscriptTail,
  type CloudWireParseResult,
  type CoreSessionAttachment,
  type CoreSessionTerminal,
  type CoreSessionTerminalAttach,
} from '@/lib/cloud/core-wire';
import type {
  CloudSessionTerminalCredential,
  CloudSessionTerminalKeepaliveRequest,
  CloudSessionTerminalKeepaliveResult,
  CloudSessionFileContent,
  CloudSessionFileListing,
  CloudSessionFileIndex,
  CloudSessionFileWriteRequest,
  CloudSessionFileWriteResult,
  CloudSessionPathMutationResult,
} from '@canopy/protocol/cloud-session';
import { z } from 'zod';
import {
  getAgenticCoreConfig,
  isAgenticCoreDirectOrigin,
  type AgenticCoreConfig,
} from './config';
import {
  parseCoreDelegationClose,
  parseCoreDelegationList,
  parseCoreDelegationLookup,
  parseCoreDelegationMessageReceipt,
  parseCoreDelegationResultPage,
  parseCoreDelegationSnapshot,
  parseCoreDelegationSteeringReceipt,
  parseCoreDelegationStop,
  type CoreDelegationClose,
  type CoreDelegationCreateRequest,
  type CoreDelegationList,
  type CoreDelegationListQuery,
  type CoreDelegationLookup,
  type CoreDelegationMessageReceipt,
  type CoreDelegationMessageRequest,
  type CoreDelegationResultPage,
  type CoreDelegationResultQuery,
  type CoreDelegationSnapshot,
  type CoreDelegationSteeringReceipt,
  type CoreDelegationStop,
} from './core-delegations';
import {
  parseCoreRunGitHubCredentials,
  parseCoreRunSandbox,
  parseCoreSandboxProcess,
  parseCoreSandboxProcessPage,
  type CoreRunGitHubCredentials,
  type CoreRunGitHubCredentialsOpenRequest,
  type CoreRunSandbox,
  type CoreRunSandboxCreateRequest,
  type CoreSandboxProcess,
  type CoreSandboxProcessPage,
  type CoreSandboxProcessStartRequest,
} from './core-run-sandboxes';
import type {
  CoreWorkspaceFileRef,
  CoreWorkspaceFilePage,
  CoreWorkspaceFilesRepairResult,
  CoreAgentDefinition,
  CoreAttachmentRef,
  CoreAdditionalContextItem,
  CoreDeliverablePage,
  CoreGitBranchRenameRequest,
  CoreGitChanges,
  CoreGitCommitRequest,
  CoreGitFetchRequest,
  CoreGitPinnedHeadRequest,
  CoreGitChangeSet,
  CoreGitCheckpointRequest,
  CoreGitDiff,
  CoreGitScope,
  CoreGitMutationQuery,
  CoreGitOperation,
  CoreGitRestoreCheckpointRequest,
  CoreGitStatus,
  CoreProjectCheckoutOverride,
  CoreSandboxMembershipClaim,
  ForkSessionInput,
  ForkSessionResult,
  CoreModelDefinition,
  CoreThinkingUpdate,
  PostMessageInput,
  PostMessageResult,
  AgentTurnInterruptResult,
  CoreTurnInterruptReason,
  SessionCapabilityBundle,
  StartSessionInput,
  StartSessionResult,
} from './types';
import {
  parseQueuedTurnEditHoldReceipt,
  parseQueuedTurnEditHoldReleaseReceipt,
  parseConversationCommandFenceReceipt,
  type ConversationCommandFenceReceipt,
  type QueuedTurnEditHoldInput,
  type QueuedTurnEditHoldReceipt,
  type QueuedTurnEditHoldReleaseReceipt,
  parseConversationAcceptedTurn,
  parseConversationCommandReceipt,
  parseConversationHistoryPage,
  parseConversationSnapshot,
  type ConversationAcceptedTurn,
  type ConversationCommandInput,
  type ConversationCommandReceipt,
  type CoreConversationSendInput,
  type ConversationHistoryPage,
  type ConversationSnapshot,
} from '@/lib/cloud/conversation-v2-wire';

import {
  parseCoreAgentTaskControls,
  parseCoreAgentTaskStopAllReceipt,
  parseCoreAgentTaskStopReceipt,
  type CoreAgentTaskControls,
  type CoreAgentTaskStopAllReceipt,
  type CoreAgentTaskStopReceipt,
} from '@/lib/cloud/agent-task-stop-wire';
import {
  parseCoreBackgroundWork,
  type CloudBackgroundWork,
} from '@/lib/cloud/background-work-wire';
import {
  parseCoreAgentSessionInteractions,
  type CoreAgentSessionInteraction,
} from '@/lib/cloud/agent-interaction-wire';
import {
  parseCoreSecretSubmitResult,
  parseCoreSessionSecrets,
  type CoreSecretSubmission,
  type CoreSecretSubmitResult,
  type CoreSessionSecret,
} from '@/lib/cloud/agent-secret-wire';

const AGENT_CONVERSATION_CAPABILITIES_HEADER =
  'x-agent-conversation-capabilities';
const ANNOUNCED_CONVERSATION_CAPABILITIES: Readonly<Record<string, string>> = {
  [AGENT_CONVERSATION_CAPABILITIES_HEADER]: AGENT_CONVERSATION_TASKS_CAPABILITY,
};

/** The capability a message post announces when its sender can answer secret requests. */
export const AGENT_CONVERSATION_SECRET_REQUESTS_CAPABILITY = 'secret_requests';
const SECRET_REQUESTS_ANNOUNCED: Readonly<Record<string, string>> = {
  [AGENT_CONVERSATION_CAPABILITIES_HEADER]:
    AGENT_CONVERSATION_SECRET_REQUESTS_CAPABILITY,
};

/** Core sends agent task frames only to a caller that announces them. */
function conversationCapabilityHeaders(
  agentTasks: boolean | undefined,
): Readonly<Record<string, string>> {
  return agentTasks === true ? ANNOUNCED_CONVERSATION_CAPABILITIES : {};
}

export class CoreApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body?: unknown;
  readonly metadata?: unknown;

  constructor(status: number, message: string, code?: string, body?: unknown) {
    super(message);
    this.name = 'CoreApiError';
    this.status = status;
    this.code = code;
    this.body = body;
    this.metadata =
      typeof body === 'object' && body !== null && 'metadata' in body
        ? body.metadata
        : undefined;
  }
}

/** Sandbox key baked into every cloud session (referenced by defaultSandboxKey). */
export const CLOUD_SANDBOX_KEY = 'cloud';

/** `CoreApiError.code` for a 2xx body that does not match core's own contract. */
export const CORE_CONTRACT_VIOLATION = 'CORE_CONTRACT_VIOLATION';

/**
 * Lifetime of a cloud sandbox. 40 min: the default expired between turns in
 * testing, making follow-up file work fail with 410s. A sandbox that has timed
 * out is revived by Core's own `ensure` on the next message, so this is a
 * dormancy window rather than a deadline.
 *
 * Exported because it is also the window the per-user provisioning bound
 * (`cloud-service`) counts over — the two must not drift, or the bound either
 * outlives the capacity it is protecting or frees it while it is still held.
 */
export const CLOUD_SANDBOX_TIMEOUT_MS = 2_400_000;

/** One latest snapshot, retained for 30 days and deleted when evicted. */
export const CLOUD_SANDBOX_SNAPSHOT_RETENTION = {
  count: 1,
  expiration: 2_592_000_000,
  deleteEvicted: true,
} as const;

/** Deadline for a workspace-sandbox provisioning attempt against Core. */
export const CORE_SANDBOX_PROVISION_TIMEOUT_MS = 15_000;

/** Deadline for capability-blob discovery and one idempotent blob upload. */
const CORE_CAPABILITY_BLOB_REQUEST_TIMEOUT_MS = 15_000;
export const CORE_ATTACHMENT_UPLOAD_TIMEOUT_MS = 60_000;

/**
 * Default deadline for every facade call that neither sets its own `timeoutMs`
 * nor hands in a caller-owned `signal`. Before this existed, a Core call with
 * no explicit bound (`startAgentSession`, `postMessage`, the global definition
 * GETs, ...) could hang for as long as the socket did, pinning the request
 * that made it. Generous on purpose — well past any healthy Core response,
 * including a session create — and overridable per call; callers that pass a
 * `signal` keep sole ownership of their lifetime, unchanged.
 */
export const CORE_FETCH_DEFAULT_TIMEOUT_MS = 60_000;

/**
 * TTL for the two global, account-independent definition GETs
 * (`/global/agent-model-definitions`, `/global/agent-definitions/{id}`).
 * These back every model-policy assertion and the model catalog, change on
 * the order of deploys rather than requests, and were fetched from Core on
 * every call — twice per chat create. Sixty seconds keeps a policy or catalog
 * edit visible quickly while collapsing the per-request fan-out to one
 * upstream read per process per minute.
 */
export const CORE_GLOBAL_DEFINITION_CACHE_TTL_MS = 60_000;

/**
 * One cached global GET: the promise is stored the moment the load starts, so
 * concurrent callers share a single in-flight request, and a rejection evicts
 * itself so a transient Core failure is never served for a full TTL.
 */
interface GlobalDefinitionCacheSlot<T> {
  readonly promise: Promise<T>;
  expiresAtMs: number;
}

function throughGlobalDefinitionCache<T>(
  read: () => GlobalDefinitionCacheSlot<T> | undefined,
  write: (slot: GlobalDefinitionCacheSlot<T> | undefined) => void,
  load: () => Promise<T>,
): Promise<T> {
  const existing = read();
  if (existing !== undefined && existing.expiresAtMs > Date.now()) {
    return existing.promise;
  }
  const promise = load();
  const slot: GlobalDefinitionCacheSlot<T> = {
    promise,
    // Keep sharing the request while it is in flight. Network timeout still
    // bounds the load; the freshness window begins only once data arrives.
    expiresAtMs: Number.POSITIVE_INFINITY,
  };
  write(slot);
  const evictFailure = (): void => {
    if (read() === slot) write(undefined);
  };
  // Attach both branches so an unconsumed rejection here is never the one
  // Node reports as unhandled (the caller still gets the original promise).
  void promise.then(() => {
    slot.expiresAtMs = Date.now() + CORE_GLOBAL_DEFINITION_CACHE_TTL_MS;
  }, evictFailure);
  return promise;
}

interface CoreRequestOptions {
  readonly signal?: AbortSignal;
}

/**
 * A message post's options. `secretRequests` announces the
 * `secret_requests` capability: Core offers the agent its secret tools only
 * while the latest message's poster announced it (agent secret requests).
 */
export interface CoreMessagePostOptions extends CoreRequestOptions {
  readonly secretRequests?: boolean;
}

/** Context-item `placement` (REG-3115). */
export const CORE_CONTEXT_ITEM_PLACEMENT_CAPABILITY = 'context-item-placement';
/** The message `sender` field (REG-3116). */
export const CORE_MESSAGE_SENDER_CAPABILITY = 'message-sender';

const CORE_CAPABILITIES_TIMEOUT_MS = 5_000;

const capabilitiesResponseSchema = z.object({
  capabilities: z.array(z.string()),
});

/**
 * One capability state a session message can be posted under: whether Core
 * receives context-item `placement` and the message `sender`.
 */
interface MessageFieldVariant {
  readonly placement: boolean;
  readonly sender: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a message body asks for placement on any context item. */
function asksForPlacement(body: Readonly<Record<string, unknown>>): boolean {
  const items = body.additionalContext;
  return (
    Array.isArray(items) &&
    items.some(
      (item) =>
        isPlainRecord(item) &&
        ('placement' in item || item.instructionOnly === true),
    )
  );
}

/**
 * The body Core receives under one capability state. Without placement,
 * items lose `placement`, an `instructionOnly` item is left out rather than
 * fenced as context, and an `additionalContext` that leaves empty is left
 * out with it. Without sender, `sender` is left out. The facade's own
 * `instructionOnly` flag never reaches Core.
 */
function messageBodyFor(
  body: Readonly<Record<string, unknown>>,
  variant: MessageFieldVariant,
): Record<string, unknown> {
  const sent: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'sender' && !variant.sender) continue;
    if (key !== 'additionalContext' || !Array.isArray(value)) {
      sent[key] = value;
      continue;
    }
    const items = value.flatMap((item: unknown): unknown[] => {
      if (!isPlainRecord(item)) return [item];
      if (!variant.placement && item.instructionOnly === true) return [];
      return [
        Object.fromEntries(
          Object.entries(item).filter(
            ([field]) =>
              field !== 'instructionOnly' &&
              (variant.placement || field !== 'placement'),
          ),
        ),
      ];
    });
    if (items.length > 0 || value.length === 0) sent[key] = items;
  }
  return sent;
}

/**
 * Every capability state that changes what a body sends, in a fixed order:
 * placement and sender, placement alone, sender alone, neither. A pure
 * function of the requested body, so a retry from any process walks the same
 * variants. A body with neither field has the one variant.
 */
function messageFieldVariants(
  body: Readonly<Record<string, unknown>>,
): readonly MessageFieldVariant[] {
  const placements = asksForPlacement(body) ? [true, false] : [true];
  const senders = body.sender !== undefined ? [true, false] : [true];
  return placements.flatMap((placement) =>
    senders.map((sender) => ({ placement, sender })),
  );
}

/** Core's 400 for a field it does not accept: `placement` or `sender`. */
function rejectsNewerMessageField(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 400 &&
    /\b(placement|sender)\b/.test(error.message)
  );
}

/** Core already holds the request id for a message with another payload. */
function isMessageRequestConflict(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'IDEMPOTENCY_KEY_CONFLICT'
  );
}

/**
 * How Core launches a freshly reserved sandbox. `DEFERRED` persists the row
 * (and its id) without materializing — or billing — a VM until the first
 * session message ensures it; `IMMEDIATE` also materializes the VM right away.
 * Either way the create stays idempotent on `name`: an adopt-by-name replay
 * hands back the standing sandbox and the mode changes nothing about it.
 */
export type CoreSandboxLaunchMode = 'DEFERRED' | 'IMMEDIATE';

export interface SandboxTemplateInput {
  readonly name: string;
  readonly contextAccountBillingProfileId: string;
  /**
   * Plaintext environment baked into every sandbox cut from the template.
   * Sent only when stated: Core rejects unknown body fields, and an unstated key
   * keeps an existing caller's body byte-identical. `{}` is a stated value.
   */
  readonly envPlaintext?: Readonly<Record<string, string>>;
  /**
   * Whether sandboxes cut from the template keep their filesystem across stops.
   * Sent only when stated; Core defaults an absent value to `true`, so `false`
   * is a value to send, not to drop.
   */
  readonly persistent?: boolean;
}

function sandboxTemplateBody(input: SandboxTemplateInput): object {
  return {
    name: input.name,
    contextAccountBillingProfileId: input.contextAccountBillingProfileId,
    runtime: 'node24',
    vcpus: 2,
    timeoutMs: CLOUD_SANDBOX_TIMEOUT_MS,
    keepLastSnapshots: CLOUD_SANDBOX_SNAPSHOT_RETENTION,
    ...(input.envPlaintext === undefined
      ? {}
      : { envPlaintext: { ...input.envPlaintext } }),
    ...(input.persistent === undefined ? {} : { persistent: input.persistent }),
  };
}

/**
 * One command in a template mount's setup or teardown replacement, exactly the
 * shape compiled manifest commands have. Only these fields are ever sent:
 * `cwd` only when set (Core runs an unset `cwd` at the mount root; a
 * multi-repo child's command runs in `repos/<id>` under it), and `sortOrder`
 * stays unset (Core then uses the array index).
 */
export interface SandboxTemplateCommandInput {
  readonly command: string;
  readonly timeoutMs: number;
  readonly continueOnError: boolean;
  readonly cwd?: string;
}

/** One new mount on a template: a Core project checked out at one subdirectory. */
export interface SandboxTemplateProjectInput {
  readonly contextAccountProjectId: string;
  readonly subdirectoryName: string;
  readonly sortOrder: number;
}

function sandboxTemplateCommandsBody(
  commands: readonly SandboxTemplateCommandInput[],
): object {
  return {
    commands: commands.map((command) => ({
      command: command.command,
      timeoutMs: command.timeoutMs,
      continueOnError: command.continueOnError,
      ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
    })),
  };
}

/**
 * The turn-configuration fields the session-start body and the per-message body
 * BOTH carry.
 */
interface CoreTurnConfig {
  readonly modelDefinitionId?: string;
  readonly thinkingEffort?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly capabilityBundle?: SessionCapabilityBundle;
  readonly additionalContext?: readonly CoreAdditionalContextItem[];
}

/**
 * Write the shared turn configuration onto an outgoing request body.
 *
 * ONE builder for both call sites because they had already drifted: the
 * per-message path accepted a thinking level and never serialized it, so
 * changing the level on a live cloud chat moved the chip and left inference
 * exactly where it was (CAN-2339). Two hand-rolled `if` ladders over the same
 * three fields is the shape that lets a field exist on one and not the other.
 *
 * Omission and value are different things on the wire. `undefined` means "not
 * stated": the key is ABSENT, so Core preserves whatever the session already
 * has. Every stated value is sent verbatim — including `'off'`, which Core
 * accepts as a real effort rather than as silence, and `null`, which clears a
 * sticky override.
 *
 * The capability bundle (REG-2782) travels as an opaque `{digest, payload}`
 * blob the runner applies at session start or at this turn's boundary
 * (`selectTurnBundle`, REG-2778's side of the contract). Attached only when the
 * caller resolved or staged one, so a default session start and an ordinary
 * send keep their exact pre-existing bodies — Core rejects unknown body fields,
 * and a selections-bearing request therefore requires the Core DTO that accepts
 * this key.
 *
 * `additionalContext` is message-owned and therefore supplied only by the
 * post-message call site. Keeping it in this one insertion point prevents a
 * future turn field from silently reaching start but not message (or vice
 * versa), while an absent value preserves byte-identical plain-text bodies.
 */
function applyCoreTurnConfig(
  body: Record<string, unknown>,
  config: CoreTurnConfig,
): void {
  if (config.modelDefinitionId !== undefined) {
    body.modelDefinitionId = config.modelDefinitionId;
  }
  if (config.thinkingEffort !== undefined) {
    body.thinkingEffort = config.thinkingEffort;
  }
  if (config.fastMode !== undefined) {
    body.fastMode = config.fastMode;
  }
  if (config.capabilityBundle !== undefined) {
    body.capabilityBundle = {
      digest: config.capabilityBundle.digest,
      payload: config.capabilityBundle.payload,
    };
  }
  if (config.additionalContext !== undefined) {
    body.additionalContext = config.additionalContext;
  }
}

/**
 * Reads whose undecodable 2xx body is reported as a sanitized
 * `CORE_CONTRACT_VIOLATION` (no decoder text, which can quote response
 * fragments) instead of a raw `SyntaxError`. The label completes the sentence
 * "agentic-core returned unreadable <label> JSON".
 */
type CoreJsonContractLabel =
  | 'terminal session'
  | 'terminal keepalive'
  | 'terminal'
  | 'terminal list'
  | 'terminal attach'
  | 'GitHub project source repository list'
  | 'project'
  | 'sandbox template'
  | 'sandbox template mount'
  | 'sandbox template commands'
  | 'sandbox'
  | 'sandbox detail'
  | 'sandbox list'
  | 'sandbox stop result'
  | 'sandbox teardown result'
  | 'sandbox archive fence'
  | 'sandbox membership operation'
  | 'sandbox command'
  | 'session git status'
  | 'session git changes'
  | 'session git diff'
  | 'session git operation'
  | 'agent task summaries'
  | 'agent task list'
  | 'agent task transcript'
  | 'background work extend'
  | 'session detail'
  | 'task stop'
  | 'task stop-all'
  | 'wake resume'
  | 'session interactions'
  | 'secret submission'
  | 'session secrets'
  | 'interaction response'
  | 'delegation'
  | 'delegation lookup'
  | 'delegation close'
  | 'delegation list'
  | 'delegation message'
  | 'delegation stop'
  | 'delegation result'
  | 'delegation steering request'
  | 'run sandbox'
  | 'run GitHub credentials'
  | 'sandbox process';

/**
 * Take a boundary parse result or fail the call. A 502 (not a 500): core
 * answered, but with something this client cannot read, and the route handlers
 * already pass a `CoreApiError` status straight through.
 */
function orThrow<T>(result: CloudWireParseResult<T>, subject: string): T {
  if (result.ok) return result.value;
  throw new CoreApiError(
    502,
    `agentic-core returned an unreadable ${subject}: ${result.issue}`,
    CORE_CONTRACT_VIOLATION,
  );
}

function conversationOrThrow<T>(
  parser: (value: unknown) => T,
  value: unknown,
  subject: string,
): T {
  try {
    return parser(value);
  } catch (error) {
    throw new CoreApiError(
      502,
      `agentic-core returned an unreadable ${subject}: ${error instanceof Error ? error.message : String(error)}`,
      CORE_CONTRACT_VIOLATION,
    );
  }
}

function conversationContractViolation(message: string): never {
  throw new CoreApiError(502, message, CORE_CONTRACT_VIOLATION);
}

const coreModelDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional().catch(undefined),
  contextWindow: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .catch(undefined),
  provider: z.string().optional().catch(undefined),
  gatewayId: z.string().optional().catch(undefined),
  fastGatewayId: z.string().nullable().optional().catch(undefined),
  fastModeSupported: z.boolean().optional().catch(undefined),
  isActive: z.boolean().optional().catch(undefined),
  /*
   * The harness core BINDS this model to, which is authoritative over any
   * local recommendation: it decides which models share a runtime, and so
   * which switches a chat can survive. Optional because a core that predates
   * the field simply omits it, and null for a loop-driven row.
   */
  harness: z
    .union([z.literal('CLAUDE_CODE'), z.literal('CODEX')])
    .nullable()
    .optional()
    .catch(undefined),
  thinkingEffortLevels: z.array(z.string()).optional().catch(undefined),
  agentModelFamily: z
    .object({ identifier: z.string(), name: z.string() })
    .nullable()
    .optional()
    .catch(undefined),
});

const coreModelDefinitionsSchema = z.union([
  z.array(coreModelDefinitionSchema),
  z.object({ items: z.array(coreModelDefinitionSchema) }),
]);

/**
 * Core's `github_app_installation_adoption` response. Every field Web relies on
 * is checked, never coerced: a malformed `created`/`repositoryCount` must not
 * become `false`/`0`, because a caller reads them as adoption evidence.
 */
const githubAppAdoptionSchema = z.object({
  '@type': z.literal('github_app_installation_adoption'),
  projectSourceId: z.uuid(),
  created: z.boolean(),
  repositoryCount: z.number().int().nonnegative(),
});

const postMessageResultSchema = z.object({
  message: z.unknown(),
  replayed: z.boolean(),
  resumed: z.boolean().optional(),
  streamAfter: z.string().optional(),
});

const agentTurnInterruptResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('interrupt_requested'),
    turnId: z.string(),
  }),
  z.object({ outcome: z.literal('already_terminal'), turnId: z.string() }),
  z.object({
    outcome: z.literal('superseded'),
    turnId: z.string(),
    activeTurnId: z.string().optional(),
  }),
]);

/** `GET /context-accounts/:id/agent-task-summaries` filters (REG-3089). */
export interface CoreAgentTaskSummariesQuery {
  /** 1 to 100 Core session ids. */
  readonly agentSessionIds: readonly string[];
  readonly kind?: 'subagent' | 'background_shell';
  readonly cursor?: string;
  readonly limit?: number;
}

/** `GET .../agent-sessions/:id/tasks` filters (REG-3089). */
export interface CoreAgentTaskListQuery {
  readonly kind?: 'subagent' | 'background_shell';
  readonly status?: 'live' | 'all';
  readonly taskIds?: readonly string[];
  readonly cursor?: string;
  readonly limit?: number;
}

/** `GET .../tasks/:taskId/transcript?direction=backward` bounds (REG-3089). */
export interface CoreAgentTaskTranscriptBackwardQuery {
  readonly messageBefore?: string;
  readonly eventBefore?: string;
  readonly limit: number;
}

function appendAll(
  params: URLSearchParams,
  name: string,
  values: readonly string[] | undefined,
): void {
  for (const value of values ?? []) params.append(name, value);
}

function queryString(params: URLSearchParams): string {
  return params.size > 0 ? `?${params.toString()}` : '';
}

/** Total, whole-list-strict parser for Core's global model catalog. */
function parseCoreModelDefinitions(
  value: unknown,
): CloudWireParseResult<readonly CoreModelDefinition[]> {
  const parsed = coreModelDefinitionsSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, issue: z.prettifyError(parsed.error) };
  }
  return {
    ok: true,
    value: Array.isArray(parsed.data) ? parsed.data : parsed.data.items,
  };
}

export interface CoreFacade {
  createContextAccount(input: {
    name: string;
  }): Promise<{ externalId: string }>;
  findMissingCapabilityBlobs(
    accountId: string,
    hashes: readonly string[],
  ): Promise<readonly string[]>;
  uploadCapabilityBlob(
    accountId: string,
    sha256: string,
    content: Uint8Array<ArrayBuffer>,
  ): Promise<void>;
  uploadSessionAttachment(
    accountId: string,
    sessionId: string,
    content: Uint8Array<ArrayBuffer>,
    input: {
      filename: string;
      mediaType: string;
      contentSha256: string;
      signal?: AbortSignal;
    },
  ): Promise<CoreAttachmentRef>;
  deleteAgentSession(
    accountId: string,
    sessionId: string,
    options?: CoreRequestOptions,
  ): Promise<{ complete: boolean }>;
  deleteSandbox(
    accountId: string,
    sandboxId: string,
    options?: CoreRequestOptions,
  ): Promise<{ complete: boolean }>;
  /**
   * Creates and starts the sandbox of one cloud run incarnation (REG-3145,
   * `POST .../run-sandboxes`, 202). A replay with the same run and
   * incarnation answers the same sandbox and starts a FAILED one again; 429
   * `RUN_SANDBOX_LIMIT_REACHED` at the account's limit.
   */
  createRunSandbox(
    accountId: string,
    request: CoreRunSandboxCreateRequest,
    options?: CoreRequestOptions,
  ): Promise<CoreRunSandbox>;
  /**
   * Opens a run's GitHub credential window on its run sandbox (REG-3149,
   * `POST .../run-sandboxes/:id/github-credentials`). A replay with the same
   * run, incarnation and repositories answers the open window. The run
   * sandbox's delete closes it.
   */
  openRunGitHubCredentials(
    accountId: string,
    sandboxId: string,
    request: CoreRunGitHubCredentialsOpenRequest,
    options?: CoreRequestOptions,
  ): Promise<CoreRunGitHubCredentials>;
  /**
   * Closes one incarnation's GitHub credential window on a worktree sandbox
   * (CAN-6739, `DELETE .../run-sandboxes/:id/github-credentials
   * ?incarnationId=`): clears its transform and revokes its tokens.
   * Idempotent; a newer incarnation's window answers 409
   * `RUN_GITHUB_CREDENTIALS_RUN_MISMATCH` and stays open.
   */
  closeRunGitHubCredentials(
    accountId: string,
    sandboxId: string,
    incarnationId: string,
    options?: CoreRequestOptions,
  ): Promise<void>;
  /** Tears a run sandbox down (`DELETE .../run-sandboxes/:id`, idempotent). */
  deleteRunSandbox(
    accountId: string,
    sandboxId: string,
    options?: CoreRequestOptions,
  ): Promise<void>;
  /**
   * Starts a supervised process in a READY sandbox (REG-3144), holding the
   * sandbox's RUN lease. The same idempotency key answers the first process.
   */
  startSandboxProcess(
    accountId: string,
    sandboxId: string,
    request: CoreSandboxProcessStartRequest,
    options?: CoreRequestOptions,
  ): Promise<CoreSandboxProcess>;
  getSandboxProcess(
    accountId: string,
    sandboxId: string,
    processId: string,
    options?: CoreRequestOptions,
  ): Promise<CoreSandboxProcess>;
  /**
   * Asks a supervised process to stop (REG-3144,
   * `POST .../processes/:id/signal`): a TERM as its owner, a KILL after the
   * grace. Answers at once; the record shows the stop.
   */
  stopSandboxProcess(
    accountId: string,
    sandboxId: string,
    processId: string,
    options?: CoreRequestOptions,
  ): Promise<CoreSandboxProcess>;
  /**
   * One page (up to 100) of a sandbox's supervised processes, newest first
   * (`GET .../processes`); `cursor` names the page after the one that
   * returned it.
   */
  listSandboxProcesses(
    accountId: string,
    sandboxId: string,
    options?: CoreRequestOptions & { readonly cursor?: string },
  ): Promise<CoreSandboxProcessPage>;
  findAgentSessionByClientIdempotencyKey(
    accountId: string,
    key: string,
    options?: CoreRequestOptions,
  ): Promise<{ id: string; deleted: boolean }>;
  deleteSessionAttachment(
    accountId: string,
    sessionId: string,
    attachmentId: string,
    options?: CoreRequestOptions,
  ): Promise<void>;
  /**
   * The session's attachment inventory (REG-2871 C2).
   *
   * Whole-list strict: every row goes through the same
   * `parseCoreSessionAttachment` boundary the upload response does, so a row
   * Core serializes differently fails the call as a `CoreApiError` instead of
   * reaching the sidepanel half-typed. Silently dropping an unreadable row
   * would read as "the user deleted it" on a surface whose only job is to say
   * what is attached.
   */
  listSessionAttachments(
    accountId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly CoreAttachmentRef[]>;
  /** The same rows as Core sends them, with `createdAt` (web core artifacts). */
  listSessionAttachmentRows(
    accountId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly CoreSessionAttachment[]>;
  /**
   * Raw, non-windowed byte response for one attachment's content. Mirrors
   * `downloadSessionFile`: nothing is buffered on this hop, the caller owns the
   * abort signal, and Core's canonical `content-disposition` survives intact.
   */
  downloadSessionAttachment(
    accountId: string,
    sessionId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<Response>;
  listSessionDeliverables(
    accountId: string,
    sessionId: string,
    opts?: { limit?: number; cursor?: string; signal?: AbortSignal },
  ): Promise<CoreDeliverablePage>;
  downloadSessionDeliverable(
    accountId: string,
    sessionId: string,
    deliverableId: string,
    signal?: AbortSignal,
  ): Promise<Response>;
  listWorkspaceFiles(
    accountId: string,
    workspaceId: string,
    opts?: { limit?: number; cursor?: string; signal?: AbortSignal },
  ): Promise<CoreWorkspaceFilePage>;
  downloadWorkspaceFile(
    accountId: string,
    workspaceId: string,
    fileId: string,
    opts?: { version?: string; signal?: AbortSignal },
  ): Promise<Response>;
  uploadWorkspaceFile(
    accountId: string,
    workspaceId: string,
    body: Uint8Array<ArrayBuffer>,
    meta: {
      filename: string;
      mediaType: string;
      contentSha256: string;
      operationId: string;
      expectedVersionId?: string;
      replaceFileId?: string;
      signal?: AbortSignal;
    },
  ): Promise<CoreWorkspaceFileRef>;
  removeWorkspaceFile(
    accountId: string,
    workspaceId: string,
    fileId: string,
    signal?: AbortSignal,
  ): Promise<void>;
  adoptWorkspaceAttachments(
    accountId: string,
    workspaceId: string,
    body: { agentSessionId: string; attachmentIds: readonly string[] },
    signal?: AbortSignal,
  ): Promise<readonly CoreWorkspaceFileRef[]>;
  reconcileWorkspaceFiles(
    accountId: string,
    workspaceId: string,
    body: { agentSessionIds?: readonly string[]; cursor?: string },
    signal?: AbortSignal,
  ): Promise<CoreWorkspaceFilesRepairResult>;
  createBillingProfile(
    accountId: string,
    input: { name: string },
  ): Promise<{ externalId: string }>;
  /**
   * The account's billing profiles. Core accepts no idempotency key on
   * `POST /billing-profiles`, so this list is what lets a retried account
   * provisioning run re-attach to the profile it already bought.
   */
  listBillingProfiles(
    accountId: string,
  ): Promise<readonly CloudCoreBillingProfile[]>;
  /**
   * The account's sandbox templates. Core rejects a duplicate template name
   * (`@@unique([contextAccountId, name])`) rather than returning the existing
   * row, so this list is the adopt half of the same adopt-or-create the billing
   * profile uses.
   *
   * Id and name only. Core's list rows carry no mount command arrays, so an
   * adopted template is then validated with `getSandboxTemplate`. Soft-deleted
   * templates are not listed although their names stay reserved, so a create
   * can still collide with a name this list does not show (Core answers that
   * collision with an uncoded 500).
   */
  listSandboxTemplates(
    accountId: string,
    options?: CoreRequestOptions,
  ): Promise<readonly CloudCoreSandboxTemplate[]>;
  /** The one sandbox template a cloud account owns; see `listSandboxTemplates`. */
  createSandboxTemplate(
    accountId: string,
    input: SandboxTemplateInput,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxTemplate>;
  updateSandboxTemplate(
    accountId: string,
    templateId: string,
    input: SandboxTemplateInput,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxTemplate>;
  /**
   * One sandbox template with its mounts and every mount's setup/teardown
   * command lists, files included (`GET .../sandbox-templates/{id}`). The only
   * read an adopted template is validated against: `listSandboxTemplates` rows
   * carry no command arrays, and a detail row missing them fails with a
   * contract violation rather than reading as "no commands". Core answers 404
   * for a template of another account or a soft-deleted one.
   */
  getSandboxTemplate(
    accountId: string,
    templateId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxTemplateDetail>;
  /**
   * Add one project mount to a template (`POST .../sandbox-templates/{id}/projects`,
   * 201). NOT idempotent: Core answers an overlapping path or an already
   * mounted project with `409 MOUNT_PATH_OVERLAP`, so a caller that must adopt
   * an existing mount reads `getSandboxTemplate` and matches it exactly. A 5xx
   * or a timeout does not prove the mount was not created.
   */
  createSandboxTemplateProject(
    accountId: string,
    templateId: string,
    input: SandboxTemplateProjectInput,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxTemplateMount>;
  /**
   * Replace a mount's whole setup command list (`PUT .../projects/{mount}/setup-commands`,
   * 200). Replacement, not append: re-issuing the same list converges, and `[]`
   * clears the set. Resolves with the command rows Core stored, in order.
   */
  replaceSandboxTemplateProjectSetupCommands(
    accountId: string,
    templateId: string,
    mountId: string,
    commands: readonly SandboxTemplateCommandInput[],
    options?: CoreRequestOptions,
  ): Promise<readonly CloudCoreSandboxTemplateCommand[]>;
  /** The teardown counterpart of `replaceSandboxTemplateProjectSetupCommands`. */
  replaceSandboxTemplateProjectTeardownCommands(
    accountId: string,
    templateId: string,
    mountId: string,
    commands: readonly SandboxTemplateCommandInput[],
    options?: CoreRequestOptions,
  ): Promise<readonly CloudCoreSandboxTemplateCommand[]>;
  listSandboxUsage(
    accountId: string,
    options?: { finalizedWithinHours?: number },
  ): Promise<readonly CloudCoreSandboxUsage[]>;
  /**
   * Reserve the sandbox a workspace's chats share. Answered 202 with the row
   * already persisted, so the id is usable immediately.
   *
   * IDEMPOTENT ON `name`, and the caller depends on it: Core resolves the create
   * through `findSandboxByName` before it inserts anything (verified in
   * agentic-core `context-account-sandboxes-db.provider.ts`
   * `createSandboxFromTemplateReservation`, backed by
   * `@@unique([contextAccountId, name])`), so a re-issued create under the same
   * name hands back the SAME sandbox instead of minting a second one. That is
   * the idempotency key `POST /sandboxes` takes no header for.
   */
  createSandbox(
    accountId: string,
    input: {
      name: string;
      sandboxTemplateId: string;
      /**
       * Defaults to `DEFERRED`, which keeps the reservation free until a
       * session's first message ensures the VM. `IMMEDIATE` materializes it
       * at create time instead (REG-2884's workspace-creation eager mint).
       */
      launchMode?: CoreSandboxLaunchMode;
      workspaceRuntime?: 'SHARED_AGENT';
      /**
       * Ports declared at creation (REG-2859 contract §2). For a fresh create
       * the override wins over the template's ports; a create that ADOPTS a
       * standing sandbox by name does NOT retroactively apply it, so callers
       * follow up with `updateSandboxPorts`. Omit rather than send `null`.
       */
      ports?: readonly number[];
      /**
       * Per-mount checkout of a worktree sandbox: a new branch from a pinned
       * base, or an existing branch. An override makes the mount `USER_OWNED`.
       * Part of the create's idempotency fingerprint with the env and ports,
       * so a changed value under the same `name` is a 409. Sent only when
       * stated (`[]` is a stated value).
       */
      projectCheckoutOverrides?: readonly CoreProjectCheckoutOverride[];
      /**
       * Plaintext environment for this sandbox only (REG-3021 sends exactly
       * `IS_UNSTOPPABLE_CLOUD_SANDBOX=1`). Sent only when stated.
       */
      envPlaintext?: Readonly<Record<string, string>>;
    },
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandbox>;
  /**
   * Every sandbox of the account, newest first, DELETED ones included
   * (`GET .../sandboxes`, a bare JSON array). The list is how an adopt-by-name
   * decision is made, so the facade returns it whole and untouched: callers
   * match the deterministic name by equality, never by prefix
   * (`worktree:x:r1` is a prefix of `worktree:x:r10`).
   */
  listSandboxes(accountId: string): Promise<readonly CloudCoreSandbox[]>;
  /**
   * Declare (or clear, with `null`) the ports on an existing sandbox
   * (REG-2859 contract §1). Merged into the sandbox row's settings snapshot,
   * and — since Core's live port updates (REG-2889/REG-2899 era; verified in
   * agentic-core `context-account-sandboxes.service.ts` `updateSandbox`) —
   * also PUSHED to the live VM: a READY sandbox gets a best-effort
   * `UPDATE_PORTS` operation dispatched against its running session. The live
   * apply is fail-soft on Core's side; the persisted declaration remains the
   * source of truth and applies at the next materialization/resume either
   * way. That live push is what lets a Host-mode/ports save reach the
   * workspace VM the eager mint (REG-2884) already materialized, instead of
   * waiting out an idle-stop cycle.
   */
  updateSandboxPorts(
    accountId: string,
    sandboxId: string,
    ports: readonly number[] | null,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandbox>;
  /**
   * Read one sandbox back, including the live session's forwarded routes
   * (REG-2860, contract §3). Core reports `routes` only while a sandbox
   * session is live, so a stopped sandbox answers with an empty list rather
   * than an error.
   */
  retrySandboxProjectSetup(
    accountId: string,
    sandboxId: string,
    mountId: string,
    key: string,
    expectedProviderSessionId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxDetail>;
  cancelSandboxProjectSetup(
    accountId: string,
    sandboxId: string,
    mountId: string,
    key: string,
    expectedProviderSessionId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxDetail>;
  getSandbox(
    accountId: string,
    sandboxId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxDetail>;
  /**
   * Ask Core to stop the sandbox (`POST .../sandboxes/{id}/stop`, 202). A stop
   * ends the provider session, so live terminals die; it is idempotent and
   * answers `{ requested: true }` once Core has accepted it, not once the
   * sandbox has stopped.
   */
  stopSandbox(
    accountId: string,
    sandboxId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxStopRequested>;
  /**
   * Run the sandbox's teardown commands (`POST .../sandboxes/{id}/teardown`).
   * Never wakes a stopped sandbox. The same key replays the attempt; a new key
   * retries only after a confirmed exit. A teardown during a git operation is
   * `409 SANDBOX_COMMAND_TERMINATION_PENDING`. `STARTED` is polled with
   * `getSandboxCommand`. `archiveFenceId` is sent only when given: it is the
   * archive fence owner's credential.
   */
  teardownSandbox(
    accountId: string,
    sandboxId: string,
    idempotencyKey: string,
    options?: CoreRequestOptions & { readonly archiveFenceId?: string },
  ): Promise<CloudCoreSandboxTeardown>;
  /**
   * Take, or advance, the sandbox's archive fence
   * (`POST .../sandboxes/{id}/archive-fence`, REG-3022). Core admits no new
   * writer, stops the sandbox to drain the ones running, and answers `HELD`
   * once it is stopped. Idempotent per `fenceId`; another fence holding the
   * sandbox is `409 ARCHIVE_FENCE_HELD`.
   */
  acquireSandboxArchiveFence(
    accountId: string,
    sandboxId: string,
    fenceId: string,
  ): Promise<CloudCoreSandboxArchiveFence>;
  /** Reads (and advances) one archive fence (`GET .../archive-fence/{fenceId}`). */
  getSandboxArchiveFence(
    accountId: string,
    sandboxId: string,
    fenceId: string,
  ): Promise<CloudCoreSandboxArchiveFence>;
  /**
   * Releases one archive fence (`DELETE .../archive-fence/{fenceId}`, 204).
   * Idempotent when none is held; another fence holding the sandbox is
   * `409 ARCHIVE_FENCE_NOT_HELD`.
   */
  releaseSandboxArchiveFence(
    accountId: string,
    sandboxId: string,
    fenceId: string,
  ): Promise<void>;
  /**
   * Claims one fenced membership operation (Add repository, Task 4):
   * `POST .../sandboxes/{id}/membership-operations`, 202. The same
   * `idempotencyKey` with the same request replays the operation in its
   * current state; anything different is `409 IDEMPOTENCY_KEY_REUSED`.
   * Refusals take no fence and write nothing.
   */
  claimSandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    claim: CoreSandboxMembershipClaim,
  ): Promise<CloudCoreSandboxMembershipOperation>;
  /** Reads, and advances one step, a membership operation. */
  getSandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    operationId: string,
  ): Promise<CloudCoreSandboxMembershipOperation>;
  /** Finalizes a VERIFIED operation with the commit preimage. Idempotent. */
  finalizeSandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    operationId: string,
    commitSecret: string,
  ): Promise<CloudCoreSandboxMembershipOperation>;
  /** Cancels an undecided operation with the cancel preimage. Idempotent. */
  cancelSandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    operationId: string,
    input: { readonly cancelSecret: string; readonly thenDelete?: boolean },
  ): Promise<CloudCoreSandboxMembershipOperation>;
  /** Runs a MATERIALIZATION_FAILED operation's frozen additions again. */
  retrySandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    operationId: string,
  ): Promise<CloudCoreSandboxMembershipOperation>;
  /** One sandbox command (`GET .../sandboxes/{id}/commands/{commandId}`). */
  getSandboxCommand(
    accountId: string,
    sandboxId: string,
    commandId: string,
  ): Promise<CloudCoreSandboxCommand>;
  /**
   * Cancel one sandbox command, such as a git operation
   * (`POST .../sandboxes/{id}/commands/{commandId}/cancel`). On a claimed
   * command it records intent only; the command's outcome settles it.
   */
  cancelSandboxCommand(
    accountId: string,
    sandboxId: string,
    commandId: string,
  ): Promise<void>;
  startAgentSession(
    accountId: string,
    input: StartSessionInput,
    idempotencyKey?: string,
  ): Promise<StartSessionResult>;
  getAgentConversationReadiness(
    accountId: string,
  ): Promise<CloudCoreAgentConversationReadiness>;
  /**
   * The message-request features this Core advertises
   * (`GET agent-conversation-capabilities`), cached briefly. Any failure,
   * including the 404 of a Core that predates the route, reads as none.
   */
  getAgentConversationCapabilities(): Promise<ReadonlySet<string>>;
  forkAgentSession(
    accountId: string,
    sessionId: string,
    input: ForkSessionInput,
    idempotencyKey?: string,
  ): Promise<ForkSessionResult>;
  getAgentSession(
    accountId: string,
    sessionId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSessionDetail>;
  indexSessionFiles(
    accountId: string,
    sessionId: string,
    options: {
      q?: string;
      limit?: number;
      includeHidden?: boolean;
      wake?: boolean;
      key?: string;
    },
  ): Promise<CloudSessionFileIndex>;
  /** One page of Core's live sandbox file search (REG-3122); key and wake ride in the body. */
  searchSessionFiles(
    accountId: string,
    sessionId: string,
    input: CoreSessionFileSearchRequest & {
      readonly key?: string;
      readonly wake: boolean;
    },
  ): Promise<CoreSessionFileSearchPage>;
  getAgentConversation(
    accountId: string,
    sessionId: string,
    options?: {
      readonly limit?: number;
      readonly cursor?: string;
      /** A snapshot's history window starts this many rows from the oldest (REG-3112). */
      readonly offset?: number;
      readonly signal?: AbortSignal;
      /** Announce the `agent_tasks` capability so Core includes task frames. */
      readonly agentTasks?: boolean;
    },
  ): Promise<ConversationSnapshot | ConversationHistoryPage>;
  postAgentConversationTurn(
    accountId: string,
    sessionId: string,
    input: CoreConversationSendInput,
    options?: CoreMessagePostOptions,
  ): Promise<ConversationAcceptedTurn>;
  queuedTurnEditHold(
    accountId: string,
    sessionId: string,
    turnId: string,
    input: QueuedTurnEditHoldInput,
  ): Promise<QueuedTurnEditHoldReceipt | QueuedTurnEditHoldReleaseReceipt>;
  /**
   * Fences a send's client request id on one session (CAN-6856): Core
   * answers whether it accepted the send first, or now refuses it.
   */
  fenceConversationCommand(
    accountId: string,
    sessionId: string,
    clientRequestId: string,
  ): Promise<ConversationCommandFenceReceipt>;
  commandAgentConversationTurn(
    accountId: string,
    sessionId: string,
    turnId: string,
    operation: 'edit' | 'cancel' | 'promote',
    input: ConversationCommandInput,
    options?: CoreRequestOptions,
  ): Promise<ConversationCommandReceipt>;
  listSessionFiles(
    accountId: string,
    sessionId: string,
    options: {
      path?: string;
      depth?: number;
      includeHidden?: boolean;
      limit?: number;
      wake?: boolean;
      key?: string;
    },
  ): Promise<CloudSessionFileListing>;
  readSessionFile(
    accountId: string,
    sessionId: string,
    options: {
      path: string;
      offset?: number;
      limit?: number;
      encoding?: 'utf8' | 'base64';
      wake?: boolean;
      key?: string;
    },
  ): Promise<CloudSessionFileContent>;
  /**
   * Raw, non-windowed byte response for one sandbox file; the caller owns the
   * abort signal and proxies `body` straight through. Unlike `readSessionFile`
   * this never buffers or re-encodes — Core streams the sandbox read and sets
   * the canonical `content-disposition`.
   */
  downloadSessionFile(
    accountId: string,
    sessionId: string,
    options: {
      path: string;
      key?: string;
      wake?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<Response>;
  writeSessionFile(
    accountId: string,
    sessionId: string,
    input: CloudSessionFileWriteRequest,
    options?: { key?: string; wake?: boolean },
  ): Promise<CloudSessionFileWriteResult>;
  /** Refuses an existing leaf with PATH_EXISTS, recursive or not. */
  mkdirSessionPath(
    accountId: string,
    sessionId: string,
    input: { path: string; recursive?: boolean },
    options?: { key?: string; wake?: boolean },
  ): Promise<CloudSessionPathMutationResult>;
  /** `expectedMtimeMs` makes it conditional: a changed entry is FILE_CONFLICT. */
  deleteSessionPath(
    accountId: string,
    sessionId: string,
    input: {
      path: string;
      recursive?: boolean;
      expectedSize?: number;
      expectedMtimeMs?: number;
    },
    options?: { key?: string; wake?: boolean },
  ): Promise<CloudSessionPathMutationResult>;
  /** `expectedSourceMtimeMs` makes it conditional, as for delete. */
  renameSessionPath(
    accountId: string,
    sessionId: string,
    input: {
      fromPath: string;
      toPath: string;
      expectedSourceSize?: number;
      expectedSourceMtimeMs?: number;
    },
    options?: { key?: string; wake?: boolean },
  ): Promise<CloudSessionPathMutationResult>;
  openSessionTerminal(
    accountId: string,
    sessionId: string,
    options?: { key?: string; wake?: boolean },
  ): Promise<CloudSessionTerminalCredential>;
  keepaliveSessionTerminal(
    accountId: string,
    sessionId: string,
    input: CloudSessionTerminalKeepaliveRequest,
    options?: { key?: string },
  ): Promise<CloudSessionTerminalKeepaliveResult>;
  /**
   * Durable sandbox terminals (REG-3104). Only create wakes, and only with
   * `wake`; the session owns its terminals, so another session's are absent.
   */
  createSessionTerminal(
    accountId: string,
    sessionId: string,
    input: {
      requestId: string;
      cols?: number;
      rows?: number;
      env?: Record<string, string>;
    },
    options?: { key?: string; wake?: boolean },
  ): Promise<CoreSessionTerminal>;
  listSessionTerminals(
    accountId: string,
    sessionId: string,
    options?: { key?: string },
  ): Promise<CoreSessionTerminal[]>;
  getSessionTerminal(
    accountId: string,
    sessionId: string,
    terminalId: string,
    options?: { key?: string },
  ): Promise<CoreSessionTerminal>;
  /** A fresh attach credential for one terminal; it carries a secret token. */
  attachSessionTerminal(
    accountId: string,
    sessionId: string,
    terminalId: string,
    options?: { key?: string; wake?: boolean },
  ): Promise<CoreSessionTerminalAttach>;
  /** Kills the shell; answers the exited terminal. */
  killSessionTerminal(
    accountId: string,
    sessionId: string,
    terminalId: string,
    options?: { key?: string },
  ): Promise<CoreSessionTerminal>;
  postMessage(
    accountId: string,
    sessionId: string,
    input: PostMessageInput,
    options?: CoreMessagePostOptions,
  ): Promise<PostMessageResult>;
  /**
   * Stop the session's in-flight turn. Core answers 409 AGENT_SESSION_BUSY when
   * it cannot take the session terminal, which rides out as a `CoreApiError`
   * like every other non-2xx — Stop must fail loudly on a paid surface rather
   * than report a success the turn did not honour.
   */
  cancelAgentSession(
    accountId: string,
    sessionId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSessionCancellation>;
  /**
   * Interrupt one turn. Core records `reason` on the turn's interrupt signal:
   * `user` (the default) for the user's Stop, `agent` for a stop another
   * chat's agent requested (CAN-6306).
   */
  interruptAgentSessionTurn(
    accountId: string,
    sessionId: string,
    turnId: string,
    reason?: CoreTurnInterruptReason,
  ): Promise<AgentTurnInterruptResult>;
  /**
   * Which task stop routes Core offers for the session (REG-3079), from the
   * session detail read Core annotates for `agent_tasks` callers.
   */
  getAgentTaskControls(
    accountId: string,
    sessionId: string,
  ): Promise<CoreAgentTaskControls>;
  /**
   * Keeps a session's background work running past its no-user-activity cap
   * (REG-3081, B1) and answers with the new report. 404 (unknown session or
   * background tasks off) and 409 `BACKGROUND_WORK_NOT_EXTENDABLE` ride out
   * as `CoreApiError`.
   */
  extendBackgroundWork(
    accountId: string,
    sessionId: string,
  ): Promise<CloudBackgroundWork>;
  /**
   * Records a user stop of one task. `stopped` means Core will deliver it;
   * the task itself settles later through `task.upsert`. 404 for an unknown
   * task and 409 `AGENT_TASK_NOT_STOPPABLE` ride out as `CoreApiError`.
   */
  stopAgentTask(
    accountId: string,
    sessionId: string,
    taskId: string,
  ): Promise<CoreAgentTaskStopReceipt>;
  /** Stops every live background task Core's own registry holds. */
  stopAllAgentTasks(
    accountId: string,
    sessionId: string,
  ): Promise<CoreAgentTaskStopAllReceipt>;
  /**
   * Managed delegation (CAN-6293, contract 04 section 4). `parentSessionId`
   * is the caller's own session. Create holds the child until `activate`;
   * `clientKey` is the Canopy child row's externalId and Core's idempotency
   * key. Core's error codes ride out as `CoreApiError.code`.
   */
  createAgentDelegation(
    accountId: string,
    parentSessionId: string,
    input: CoreDelegationCreateRequest & { readonly clientKey: string },
  ): Promise<CoreDelegationSnapshot>;
  /** Looks a child up by `clientKey` without ever creating one. */
  lookupAgentDelegation(
    accountId: string,
    parentSessionId: string,
    clientKey: string,
  ): Promise<CoreDelegationLookup>;
  /** One delegation in the caller's subtree. */
  getAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
  ): Promise<CoreDelegationSnapshot>;
  /** Releases the held first run; idempotent once active. */
  activateAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
    clientKey: string,
  ): Promise<CoreDelegationSnapshot>;
  /**
   * Tombstones `clientKey` and closes a held child. 409
   * `DELEGATION_ALREADY_ACTIVE` when Core activated it first.
   */
  closeAgentDelegation(
    accountId: string,
    parentSessionId: string,
    clientKey: string,
  ): Promise<CoreDelegationClose>;
  /** The caller's subtree at every depth, newest first (4.6). */
  listAgentDelegations(
    accountId: string,
    parentSessionId: string,
    query: CoreDelegationListQuery,
  ): Promise<CoreDelegationList>;
  /**
   * A follow-up (4.7), or a steer that interrupts the running child turn
   * and runs next (4.8). One run per `clientRequestId`.
   */
  messageAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
    kind: 'follow_up' | 'steer',
    input: CoreDelegationMessageRequest,
  ): Promise<CoreDelegationMessageReceipt>;
  /** Interrupts the child's running turn; the child stays retained (4.8). */
  interruptAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
  ): Promise<CoreDelegationSnapshot>;
  /** Records a stop and cancels the child session (4.9). */
  stopAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
    reason: 'parent' | 'user',
  ): Promise<CoreDelegationStop>;
  /**
   * One page of a settled result (4.11). 404 `DELEGATION_RESULT_NOT_FOUND`
   * when it names none, with the current run in the error metadata.
   */
  readAgentDelegationResult(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
    query: CoreDelegationResultQuery,
  ): Promise<CoreDelegationResultPage>;
  /** A child's request for steering from its parent (4.12), as the child. */
  requestAgentDelegationSteering(
    accountId: string,
    childSessionId: string,
    input: { readonly clientRequestId: string; readonly message: string },
  ): Promise<CoreDelegationSteeringReceipt>;
  /**
   * Lets Core start wake turns again after it paused them (REG-3078 B8).
   * Idempotent; an unknown session rides out as a 404 `CoreApiError`.
   */
  resumeAgentSessionWakes(accountId: string, sessionId: string): Promise<void>;
  /**
   * The session's questions and tool approvals (REG-3105), newest first;
   * `status` narrows the list (Core's `?status=`).
   */
  listAgentSessionInteractions(
    accountId: string,
    sessionId: string,
    status?: CoreAgentSessionInteraction['status'],
  ): Promise<CoreAgentSessionInteraction[]>;
  /**
   * Answers one interaction. Core settles only a `PENDING` one; a late or
   * duplicate answer rides out as a 409 `INTERACTION_ALREADY_RESOLVED`
   * `CoreApiError`, a malformed one as 400.
   */
  respondToAgentSessionInteraction(
    accountId: string,
    sessionId: string,
    interactionId: string,
    payload: Record<string, unknown>,
  ): Promise<void>;
  /**
   * Answers a `SECRET_REQUEST` interaction with the person's values or a
   * decline. The body holds values: it is never logged, retried by the
   * transport or put in an error. Core replays a retry with the same
   * `submissionId`; any other answer to a settled request is a 409
   * `INTERACTION_ALREADY_RESOLVED`, and a refused value a 422
   * `SECRET_REQUEST_INVALID` whose metadata names the field and reason.
   */
  submitAgentSessionSecrets(
    accountId: string,
    sessionId: string,
    interactionId: string,
    submission: CoreSecretSubmission,
  ): Promise<CoreSecretSubmitResult>;
  /** The session's usable secrets, metadata only. */
  listAgentSessionSecrets(
    accountId: string,
    sessionId: string,
  ): Promise<CoreSessionSecret[]>;
  /** Revokes one secret; a name never held is a 404 `SECRET_NOT_FOUND`. */
  revokeAgentSessionSecret(
    accountId: string,
    sessionId: string,
    name: string,
  ): Promise<void>;
  /**
   * Sampled git state of the session's worktree sandbox
   * (`GET .../git/status`); `repoId` omitted samples every mount. A read holds
   * a READONLY lease, so it never blocks a turn. A sleeping sandbox is
   * `409 SANDBOX_NOT_READY` unless `wake` is true (billable); a sandbox that is
   * not a worktree is `409 GIT_SANDBOX_UNSUPPORTED`. `archiveFenceId`, sent
   * only when given, is the archive fence owner's credential.
   */
  getSessionGitStatus(
    accountId: string,
    sessionId: string,
    query: {
      key: 'cloud';
      wake: boolean;
      repoId?: string;
      archiveFenceId?: string;
    },
    options?: CoreRequestOptions,
  ): Promise<CoreGitStatus>;
  /** Uncommitted changes of one repository (`GET .../git/changes`). */
  getSessionGitChanges(
    accountId: string,
    sessionId: string,
    query: {
      key: 'cloud';
      wake: boolean;
      repoId: string;
      scope: 'uncommitted';
    },
  ): Promise<CoreGitChanges>;
  /**
   * Changed files of one repository for any `scope`, with the sample's
   * generation, base and merge base (`GET .../git/changes`). `base` is the
   * branch committed and combined ranges resolve against; Core ignores it for
   * `uncommitted`. Never wakes: the browser read paths have no wake consent.
   */
  getSessionGitChangeSet(
    accountId: string,
    sessionId: string,
    query: {
      key: 'cloud';
      wake: false;
      repoId: string;
      scope: CoreGitScope;
      base?: string;
    },
    options?: CoreRequestOptions,
  ): Promise<CoreGitChangeSet>;
  /** One path's patch in one repository (`GET .../git/diff`); never wakes. */
  getSessionGitDiff(
    accountId: string,
    sessionId: string,
    query: {
      key: 'cloud';
      wake: false;
      repoId: string;
      scope: CoreGitScope;
      path: string;
      base?: string;
    },
    options?: CoreRequestOptions,
  ): Promise<CoreGitDiff>;
  /**
   * Publish a checkpoint of the worktree (`POST .../git/checkpoint`). Every git
   * mutation requires `idempotencyKey` (sent as the `idempotency-key` header),
   * answers 200 with an operation receipt that may still be running, and puts
   * `repoId` in the body, never the query. The response ending is not evidence
   * of failure: poll `getSessionGitOperation`. Busy answers are 409s
   * (`SANDBOX_LEASE_CONFLICT` carries `metadata.retryAfterMs`,
   * `SANDBOX_COMMAND_TERMINATION_PENDING`, `SANDBOX_GITHUB_AUTH_CONFLICT`); the
   * network gate is `503 SANDBOX_GIT_NETWORK_OPERATIONS_DISABLED`.
   */
  postSessionGitCheckpoint(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitCheckpointRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  /** Restore a source sandbox's checkpoint into a clean destination checkout. */
  postSessionGitRestoreCheckpoint(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitRestoreCheckpointRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  /** Rename the worktree's branch locally (`POST .../git/branch`). */
  postSessionGitBranchRename(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitBranchRenameRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  /** Fetch origin refs (`POST .../git/fetch`) without moving HEAD or files. */
  postSessionGitFetch(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitFetchRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  /** Commit the worktree's changes as `author` (`POST .../git/commit`). */
  postSessionGitCommit(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitCommitRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  /** Push the pinned head to its branch (`POST .../git/push`), never forced. */
  postSessionGitPush(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitPinnedHeadRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  /** Fast-forward the branch from its upstream (`POST .../git/pull`). */
  postSessionGitPull(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitPinnedHeadRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  /** Poll one git operation (`GET .../git/operations/{id}`); never wakes. */
  getSessionGitOperation(
    accountId: string,
    sessionId: string,
    operationId: string,
    query: { key: 'cloud'; repoId?: string },
  ): Promise<CoreGitOperation>;
  listMessages(
    accountId: string,
    sessionId: string,
    opts?: {
      limit?: number;
      direction?: 'forward' | 'backward';
      /** Forward only: messages with a sequence greater than this. */
      after?: number;
      signal?: AbortSignal;
    },
  ): Promise<readonly CloudCoreMessage[]>;
  /**
   * One page of the session's durable CLIENT event log, oldest first.
   *
   * The reload evidence for tools: core persists `tool.call`/`tool.result` as
   * durable rows with their own `occurredAt`, and this is the only endpoint
   * that hands them back with that timestamp intact. `listMessages` cannot —
   * core writes no TOOL message rows, and an assistant message's `content` is
   * plain text.
   *
   * Returns the PAGE, not just its rows: a caller walking the log needs core's
   * own row count and last cursor, which readable rows alone cannot supply.
   */
  listSessionEvents(
    accountId: string,
    sessionId: string,
    opts?: { after?: string; limit?: number; agentTasks?: boolean },
  ): Promise<CloudCoreSessionEventPage>;
  /**
   * Per-session task counts (REG-3089), unparsed. Only a Core that reads the
   * filters answers with `agentTaskSummariesV2`.
   */
  listAgentTaskSummaries(
    accountId: string,
    query: CoreAgentTaskSummariesQuery,
  ): Promise<unknown>;
  /** One page of a session's tasks with REG-3089 cursors, unparsed. */
  listAgentSessionTasks(
    accountId: string,
    sessionId: string,
    query: CoreAgentTaskListQuery,
  ): Promise<unknown>;
  /** One backward page of a task's transcript (REG-3089), unparsed. */
  getAgentTaskTranscriptBackward(
    accountId: string,
    sessionId: string,
    taskId: string,
    query: CoreAgentTaskTranscriptBackwardQuery,
  ): Promise<unknown>;
  /** Atomic terminal tail used only to retire effectively archived chats. */
  getTerminalTranscriptTail(
    accountId: string,
    sessionId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreTerminalTranscriptTail>;
  /** Raw SSE response for byte-proxying; caller owns the abort signal. */
  streamEvents(
    accountId: string,
    sessionId: string,
    opts: {
      after?: string;
      lastEventId?: string;
      signal: AbortSignal;
      agentTasks?: boolean;
    },
  ): Promise<Response>;
  listModelDefinitions(opts?: {
    signal?: AbortSignal;
  }): Promise<readonly CoreModelDefinition[]>;
  /** Global definitions plus the account's own, uncached (CAN-5811). */
  listAccountModelDefinitions(
    accountId: string,
  ): Promise<readonly CoreModelDefinition[]>;
  /** Keep an account-scoped definition in step with its source (CAN-5811). */
  updateAccountModelDefinition(
    accountId: string,
    definitionId: string,
    input: {
      readonly name: string;
      readonly provider: 'ANTHROPIC' | 'OPENAI';
      readonly harness: 'CLAUDE_CODE' | 'CODEX';
      readonly contextWindow: number;
      readonly thinkingEffortLevels: readonly string[];
    },
  ): Promise<void>;
  /** An account-scoped definition; Core refuses a duplicate `gatewayId` with 409. */
  createAccountModelDefinition(
    accountId: string,
    input: {
      readonly name: string;
      readonly provider: 'ANTHROPIC' | 'OPENAI';
      readonly gatewayId: string;
      readonly harness: 'CLAUDE_CODE' | 'CODEX';
      readonly contextWindow?: number;
      readonly thinkingEffortLevels: readonly string[];
    },
  ): Promise<void>;
  getAgentDefinition(
    agentDefinitionId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<CoreAgentDefinition>;
  /**
   * Ask Core to adopt a GitHub App installation for a context account.
   *
   * `accountId` is the Core context account (`CloudAccount.coreContextAccountId`).
   * `installationId` is GitHub's decimal installation id and stays a string end
   * to end. `githubAccountId` is the id of the account that OWNS the
   * installation (what GitHub reported for it), never the connecting user's id:
   * Core re-fetches the installation with its own App JWT and rejects a
   * mismatch. No user OAuth credential is sent; the call carries only the
   * internal service authorization every facade call has.
   *
   * Adoption is idempotent discovery metadata (it records the installation and
   * links a project source) and grants no repository write access. Failures
   * surface as `CoreApiError` with Core's own status and code
   * (`GITHUB_APP_NOT_CONFIGURED`, `GITHUB_INSTALLATION_NOT_FOUND`,
   * `GITHUB_INSTALLATION_NOT_ACTIVE`, `GITHUB_INSTALLATION_APP_MISMATCH`,
   * `GITHUB_INSTALLATION_ACCOUNT_MISMATCH`, ...). With no `signal`, the default
   * Core deadline applies; a caller-owned `signal` owns the lifetime instead.
   */
  adoptGithubAppInstallation(
    accountId: string,
    installationId: string,
    body: { githubAccountId: string },
    signal?: AbortSignal,
  ): Promise<{
    projectSourceId: string;
    created: boolean;
    repositoryCount: number;
  }>;
  /**
   * The repositories a GitHub project source's installation lets Core create
   * projects from (`GET .../project-sources/{source}/github/repositories`).
   * A bare, unpaged array of ACTIVE repositories. Without `refresh` Core serves
   * its cache (re-syncing on its own when older than five minutes);
   * `refresh: true` forces a GitHub re-fetch and `refresh: false` is sent
   * verbatim. Match on `githubRepositoryId`; `externalId` is Core's own UUID,
   * the only id `createProjectFromRepository` accepts. A source without an
   * ACTIVE installation answers `409 GITHUB_INSTALLATION_NOT_ACTIVE`.
   */
  listProjectSourceGithubRepositories(
    accountId: string,
    sourceId: string,
    options?: CoreRequestOptions & { readonly refresh?: boolean },
  ): Promise<readonly CloudCoreProjectSourceRepository[]>;
  /**
   * Create (or re-read) the Core project for one listed repository
   * (`POST .../project-sources/{source}/github/repositories/{id}/projects`).
   * `repositoryExternalId` is `CloudCoreProjectSourceRepository.externalId`,
   * never GitHub's numeric id (refused locally with a `TypeError`: Core would
   * answer it with a misleading `409 GITHUB_REPOSITORY_NOT_ACCESSIBLE`).
   *
   * Idempotent on source plus the repository's CURRENT `fullName`, not on the
   * GitHub id: a 201 (created) and a 200 (existing) return the same bare project
   * and are not told apart, and `name` is ignored by the 200. After a rename the
   * key can change, so the caller verifies `githubRepositoryId` on the result.
   */
  createProjectFromRepository(
    accountId: string,
    sourceId: string,
    repositoryExternalId: string,
    input: { readonly name: string },
    options?: CoreRequestOptions,
  ): Promise<CloudCoreProject>;
}

/** Canonical Core byte locator for one attachment owned by a session. */
export function coreSessionAttachmentContentSource(
  baseUrl: string,
  accountId: string,
  sessionId: string,
  attachmentId: string,
): string {
  return `${baseUrl}${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/content`;
}

/**
 * Core's validated attachment row as the rest of the app consumes it: the wire
 * fields plus the absolute byte locator every attachment ref is checked
 * against (`parseAttachmentRef` in `cloud-chat-attachments`). Shared by the
 * upload and list paths so the two can never mint different `source` values
 * for the same attachment.
 */
function toCoreAttachmentRef(
  baseUrl: string,
  accountId: string,
  sessionId: string,
  attachment: CoreSessionAttachment,
): CoreAttachmentRef {
  return {
    attachmentId: attachment.id,
    filename: attachment.filename,
    mediaType: attachment.mediaType,
    size: attachment.size,
    contentSha256: attachment.contentSha256,
    storageKind: 'blob',
    source: coreSessionAttachmentContentSource(
      baseUrl,
      accountId,
      sessionId,
      attachment.id,
    ),
  };
}

interface ErrorBodyShape {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly error?: unknown;
}

async function toApiError(response: Response): Promise<CoreApiError> {
  let body: unknown;
  let code: string | undefined;
  let message = `agentic-core request failed with ${response.status}`;
  try {
    body = await response.json();
    const shaped: ErrorBodyShape =
      typeof body === 'object' && body !== null ? body : {};
    if (typeof shaped.code === 'string') code = shaped.code;
    const detail = shaped.message ?? shaped.error;
    if (typeof detail === 'string') {
      message = `${message}: ${detail}`;
      // Core often carries the machine code in `message` when `code` is absent
      // (e.g. "BILLING_PROFILE_REQUIRED").
      if (!code && /^[A-Z0-9_]+$/.test(detail)) code = detail;
    } else if (Array.isArray(detail)) {
      message = `${message}: ${detail.join('; ')}`;
    }
  } catch {
    // Non-JSON body (Kong error page etc.) — keep the generic message.
  }
  return new CoreApiError(response.status, message, code, body);
}

function accountPath(accountId: string): string {
  return `/context-accounts/${encodeURIComponent(accountId)}`;
}

/** `…/sandboxes/{id}/membership-operations[/{operationId}]`. */
function membershipPath(
  accountId: string,
  sandboxId: string,
  operationId?: string,
): string {
  const base = `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/membership-operations`;
  return operationId === undefined
    ? base
    : `${base}/${encodeURIComponent(operationId)}`;
}

function sessionsPath(accountId: string): string {
  return `${accountPath(accountId)}/agent-sessions`;
}

/** Managed delegations under the caller's own session (CAN-6293). */
function sessionDelegationsPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/delegations`;
}

function sessionTerminalPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/terminal`;
}

/** The durable terminals (REG-3104), beside the legacy `terminal` mint. */
function sessionTerminalsPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/terminals`;
}

/**
 * One durable terminal. The id must be Core's own form: any other (`..`
 * survives encodeURIComponent and fetch would resolve it to the session
 * itself) names no terminal, so no request is sent.
 */
function durableTerminalPath(
  accountId: string,
  sessionId: string,
  terminalId: string,
): string {
  if (!/^term_[0-9a-f]{24}$/.test(terminalId))
    throw new CoreApiError(
      404,
      'Terminal not found.',
      'SANDBOX_TERMINAL_NOT_FOUND',
    );
  return `${sessionTerminalsPath(accountId, sessionId)}/${terminalId}`;
}

function sessionFilesPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/files`;
}

function sessionAttachmentsPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/attachments`;
}

function sessionDeliverablesPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/deliverables`;
}

function sessionGitPath(
  accountId: string,
  sessionId: string,
  route: string,
): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/git/${route}`;
}

/**
 * One override as Core reads it. Rebuilt per variant rather than forwarded:
 * Core rejects unknown body fields, and `existingBranch` beside `baseSha` is a
 * refusal, so nothing but the variant's own keys is ever sent.
 */
function checkoutOverrideBody(override: CoreProjectCheckoutOverride): object {
  const path =
    override.subdirectoryName === undefined
      ? {}
      : { subdirectoryName: override.subdirectoryName };
  return 'existingBranch' in override
    ? {
        templateProjectId: override.templateProjectId,
        existingBranch: override.existingBranch,
        ...path,
      }
    : {
        templateProjectId: override.templateProjectId,
        newBranch: override.newBranch,
        baseRef: override.baseRef,
        baseSha: override.baseSha,
        ...path,
      };
}

function withQuery(
  path: string,
  values: Readonly<Record<string, string | number | boolean | undefined>>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size === 0 ? path : `${path}?${params.toString()}`;
}

export function createCoreFacade(config?: AgenticCoreConfig): CoreFacade {
  const resolved = config ?? getAgenticCoreConfig();
  const { baseUrl, authToken } = resolved;
  // A direct origin (`AGENTIC_CORE_DIRECT_ORIGINS`, CAN-7958: the in-cluster
  // Service in both hosted environments) bypasses Kong, so the Kong key is
  // not sent there. Unset means every origin goes through Kong.
  const sendsKongAuthorization = !isAgenticCoreDirectOrigin(
    new URL(baseUrl).origin,
  );

  // Per-facade TTL caches for the global definition GETs. Facade-scoped rather
  // than module-scoped so every `createCoreFacade` (tests build isolated ones)
  // starts cold, while the production singleton (`getCoreFacade`) shares one
  // cache across requests — which is the point.
  let modelDefinitionsCache:
    | GlobalDefinitionCacheSlot<readonly CoreModelDefinition[]>
    | undefined;
  const agentDefinitionCache = new Map<
    string,
    GlobalDefinitionCacheSlot<CoreAgentDefinition>
  >();
  let conversationCapabilitiesCache:
    | GlobalDefinitionCacheSlot<ReadonlySet<string>>
    | undefined;

  const baseHeaders = (): Record<string, string> => ({
    ...(sendsKongAuthorization ? { authorization: `Bearer ${authToken}` } : {}),
    'user-agent': 'canopy-web-cloud-poc',
  });

  /**
   * Transport failures eligible for retry on explicitly read-only calls.
   * Socket errors and resets do not prove Core never received the request.
   * HTTP responses, JSON parse failures, and aborts are not retried.
   */
  const RETRYABLE_CONNECT_CODES = new Set([
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
    'ECONNREFUSED',
    'ECONNRESET',
  ]);

  function isRetryableConnectError(error: unknown): boolean {
    if (!(error instanceof TypeError)) return false;
    const cause: unknown = 'cause' in error ? error.cause : undefined;
    if (typeof cause !== 'object' || cause === null || !('code' in cause)) {
      return false;
    }
    return (
      typeof cause.code === 'string' && RETRYABLE_CONNECT_CODES.has(cause.code)
    );
  }

  /** One transport retry only when the caller opts in a no-wake file read. */
  async function fetchWithConnectRetry(
    url: string,
    init: RequestInit,
    retryReadOnly: boolean,
  ): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (
        !retryReadOnly ||
        init.method !== 'GET' ||
        init.signal?.aborted === true ||
        !isRetryableConnectError(error)
      ) {
        throw error;
      }
      return fetch(url, init);
    }
  }

  async function coreFetch<T>(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      timeoutMs?: number;
      retryReadOnly?: boolean;
      jsonContractLabel?: CoreJsonContractLabel;
    },
  ): Promise<T> {
    const headers = { ...baseHeaders(), ...options?.headers };
    // Every signal-less call gets a deadline: the explicit per-call timeouts
    // (sandbox provisioning, blob sync) still win, and a caller-owned signal
    // still owns the lifetime outright, but nothing can hang forever anymore.
    const timeoutMs = options?.timeoutMs ?? CORE_FETCH_DEFAULT_TIMEOUT_MS;
    const controller =
      options?.signal === undefined ? new AbortController() : null;
    const timeout =
      controller === null
        ? null
        : setTimeout(() => {
            controller.abort(
              new CoreApiError(504, 'agentic-core request timed out'),
            );
          }, timeoutMs);
    const init: RequestInit = {
      method,
      headers,
      ...(options?.signal === undefined
        ? controller === null
          ? {}
          : { signal: controller.signal }
        : { signal: options.signal }),
    };
    if (options?.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    try {
      const response = await fetchWithConnectRetry(
        `${baseUrl}${path}`,
        init,
        options?.retryReadOnly === true,
      );
      if (!response.ok) throw await toApiError(response);
      // Annotated at the declaration rather than cast: the facade trusts Core's
      // documented DTOs (shapes verified against live staging responses in
      // types.ts), and the repo forbids `as` to force a type.
      try {
        const parsed: T = await response.json();
        return parsed;
      } catch (error) {
        // Decoder errors can quote credential-bearing response fragments and
        // can originate in a different realm. Sanitize at the decode boundary,
        // with no raw cause/metadata, only for callers that opt in.
        if (options?.jsonContractLabel !== undefined) {
          if (controller?.signal.aborted) throw controller.signal.reason;
          throw new CoreApiError(
            502,
            `agentic-core returned unreadable ${options.jsonContractLabel} JSON`,
            CORE_CONTRACT_VIOLATION,
          );
        }
        throw error;
      }
    } finally {
      if (timeout !== null) clearTimeout(timeout);
    }
  }

  function coreRawFetch(
    method: string,
    path: string,
    body: Uint8Array<ArrayBuffer>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void>;
  function coreRawFetch<T>(
    method: string,
    path: string,
    body: Uint8Array<ArrayBuffer>,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      response: 'json';
    },
  ): Promise<T>;
  async function coreRawFetch(
    method: string,
    path: string,
    body: Uint8Array<ArrayBuffer>,
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      response?: 'json';
    },
  ): Promise<unknown> {
    const headers = {
      ...baseHeaders(),
      'content-type': 'application/octet-stream',
    };
    const controller = new AbortController();
    const callerSignal = options?.signal;
    const forwardAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) forwardAbort();
    else callerSignal?.addEventListener('abort', forwardAbort, { once: true });
    const timeout = setTimeout(() => {
      controller.abort(new CoreApiError(504, 'agentic-core request timed out'));
    }, options?.timeoutMs ?? CORE_CAPABILITY_BLOB_REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
      if (!response.ok) throw await toApiError(response);
      if (options?.response === 'json') {
        const parsed: unknown = await response.json();
        return parsed;
      }
    } finally {
      clearTimeout(timeout);
      callerSignal?.removeEventListener('abort', forwardAbort);
    }
  }

  /**
   * One session git mutation. The key rides in the header (Core requires it
   * nonblank), `repoId` stays in the body, and `key=cloud` is fixed: the
   * session's sandbox is always bound under the cloud key. Core waits up to
   * `waitMs` and answers 200 with whatever receipt it has, so the result may
   * still be running.
   */
  async function postSessionGitMutation(
    accountId: string,
    sessionId: string,
    route:
      | 'checkpoint'
      | 'restore-checkpoint'
      | 'branch'
      | 'fetch'
      | 'commit'
      | 'push'
      | 'pull',
    idempotencyKey: string,
    body: object,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation> {
    const raw = await coreFetch<unknown>(
      'POST',
      withQuery(sessionGitPath(accountId, sessionId, route), {
        key: CLOUD_SANDBOX_KEY,
        wake: query.wake,
        waitMs: query.waitMs,
        archiveFenceId: query.archiveFenceId,
      }),
      {
        body,
        headers: { 'idempotency-key': idempotencyKey },
        jsonContractLabel: 'session git operation',
      },
    );
    return orThrow(parseCoreGitOperation(raw), 'session git operation');
  }

  function conversationCapabilities(): Promise<ReadonlySet<string>> {
    return throughGlobalDefinitionCache(
      () => conversationCapabilitiesCache,
      (slot) => {
        conversationCapabilitiesCache = slot;
      },
      async (): Promise<ReadonlySet<string>> => {
        try {
          const body = await coreFetch<unknown>(
            'GET',
            '/agent-conversation-capabilities',
            {
              timeoutMs: CORE_CAPABILITIES_TIMEOUT_MS,
              retryReadOnly: true,
            },
          );
          const parsed = capabilitiesResponseSchema.safeParse(body);
          return new Set(parsed.success ? parsed.data.capabilities : []);
        } catch {
          return new Set();
        }
      },
    );
  }

  /**
   * Post a session message. The caller asks for each context item's
   * `placement` and for the message `sender`; this post alone decides what
   * Core receives. `placement` goes only to a Core that advertises
   * `context-item-placement`, and an `instructionOnly` item is left out
   * rather than fenced as context anywhere else; `sender` goes only to a
   * Core that advertises `message-sender`.
   *
   * A Core mid-deploy may refuse `placement` or `sender` with a 400 naming
   * it; that request was never accepted, so it is sent once more without
   * either. Core fingerprints both fields, so a retry whose request id Core
   * already holds with another payload (an earlier attempt saw other
   * capabilities, or fell back) posts the other variants of the same request
   * in `messageFieldVariants` order, at most three more posts, and returns
   * the first answer that is neither a conflict nor a refused field; a
   * resend without either field that conflicts goes on the same way. Only
   * the variant Core accepted can match, so this replays the accepted turn
   * and can never add one; when none matches, the first conflict is thrown.
   */
  async function postSessionMessage(
    accountId: string,
    sessionId: string,
    body: Readonly<Record<string, unknown>>,
    options: CoreMessagePostOptions | undefined,
  ): Promise<unknown> {
    const signal = options?.signal;
    const post = (variant: MessageFieldVariant): Promise<unknown> =>
      coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/messages`,
        {
          body: messageBodyFor(body, variant),
          // Core records the poster's capabilities with each accepted message.
          ...(options?.secretRequests === true
            ? { headers: SECRET_REQUESTS_ANNOUNCED }
            : {}),
          ...(signal === undefined ? {} : { signal }),
        },
      );
    const variants = messageFieldVariants(body);
    const same = (a: MessageFieldVariant, b: MessageFieldVariant): boolean =>
      a.placement === b.placement && a.sender === b.sender;
    let first: MessageFieldVariant = { placement: true, sender: true };
    if (variants.length > 1) {
      const capabilities = await conversationCapabilities();
      first = {
        placement:
          !asksForPlacement(body) ||
          capabilities.has(CORE_CONTEXT_ITEM_PLACEMENT_CAPABILITY),
        sender:
          body.sender === undefined ||
          capabilities.has(CORE_MESSAGE_SENDER_CAPABILITY),
      };
    }
    try {
      return await post(first);
    } catch (error) {
      const bare = variants.at(-1);
      let recovery: readonly MessageFieldVariant[];
      if (isMessageRequestConflict(error)) {
        recovery = variants;
      } else if (
        bare !== undefined &&
        !same(bare, first) &&
        rejectsNewerMessageField(error)
      ) {
        // The refused request was never accepted: the bare one goes next,
        // and the rest only if Core already holds the request id.
        recovery = [bare, ...variants];
      } else {
        throw error;
      }
      const tried: MessageFieldVariant[] = [first];
      let conflict: unknown = isMessageRequestConflict(error)
        ? error
        : undefined;
      for (const variant of recovery) {
        if (tried.some((done) => same(done, variant))) continue;
        tried.push(variant);
        try {
          return await post(variant);
        } catch (retryError) {
          if (isMessageRequestConflict(retryError)) {
            conflict ??= retryError;
          } else if (!rejectsNewerMessageField(retryError)) {
            throw retryError;
          }
        }
      }
      throw conflict ?? error;
    }
  }

  async function replaceTemplateProjectCommands(
    segment: 'setup-commands' | 'teardown-commands',
    accountId: string,
    templateId: string,
    mountId: string,
    commands: readonly SandboxTemplateCommandInput[],
    options?: CoreRequestOptions,
  ): Promise<readonly CloudCoreSandboxTemplateCommand[]> {
    const body = await coreFetch<unknown>(
      'PUT',
      `${accountPath(accountId)}/sandbox-templates/${encodeURIComponent(templateId)}/projects/${encodeURIComponent(mountId)}/${segment}`,
      {
        body: sandboxTemplateCommandsBody(commands),
        jsonContractLabel: 'sandbox template commands',
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    return orThrow(
      parseCoreSandboxTemplateCommands(body),
      'sandbox template commands',
    );
  }

  async function sessionAttachmentRows(
    accountId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly CoreSessionAttachment[]> {
    const body = await coreFetch<unknown>(
      'GET',
      sessionAttachmentsPath(accountId, sessionId),
      signal === undefined ? undefined : { signal },
    );
    if (!Array.isArray(body)) {
      throw new CoreApiError(
        502,
        'agentic-core returned an unreadable session attachment list: expected an array',
        CORE_CONTRACT_VIOLATION,
      );
    }
    return body.map((row: unknown) =>
      orThrow(
        parseCoreSessionAttachment(row, { accountId, sessionId }),
        'session attachment',
      ),
    );
  }

  return {
    async createContextAccount(input) {
      // Core's context_account DTO exposes the externalId as `id`.
      const account = await coreFetch<{ id: string }>(
        'POST',
        '/context-accounts',
        {
          body: { type: 'USER', name: input.name },
        },
      );
      return { externalId: account.id };
    },

    async findMissingCapabilityBlobs(accountId, hashes) {
      if (hashes.length > 4096) {
        throw new CoreApiError(
          400,
          'agentic-core capability blob diff accepts at most 4096 hashes',
        );
      }
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/capability-blobs/missing`,
        {
          body: { hashes },
          timeoutMs: CORE_CAPABILITY_BLOB_REQUEST_TIMEOUT_MS,
        },
      );
      return orThrow(
        parseCoreMissingCapabilityBlobs(body),
        'missing capability blob list',
      );
    },

    async uploadCapabilityBlob(accountId, sha256, content) {
      await coreRawFetch(
        'PUT',
        `${accountPath(accountId)}/capability-blobs/${encodeURIComponent(sha256)}`,
        content,
      );
    },

    async uploadSessionAttachment(accountId, sessionId, content, input) {
      const query = new URLSearchParams({
        filename: input.filename,
        mediaType: input.mediaType,
        contentSha256: input.contentSha256,
      });
      const raw = await coreRawFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/attachments/upload?${query.toString()}`,
        content,
        {
          response: 'json',
          timeoutMs: CORE_ATTACHMENT_UPLOAD_TIMEOUT_MS,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        },
      );
      return toCoreAttachmentRef(
        baseUrl,
        accountId,
        sessionId,
        orThrow(
          parseCoreSessionAttachment(raw, { accountId, sessionId }),
          'session attachment',
        ),
      );
    },

    async listSessionAttachments(accountId, sessionId, signal) {
      return (await sessionAttachmentRows(accountId, sessionId, signal)).map(
        (row) => toCoreAttachmentRef(baseUrl, accountId, sessionId, row),
      );
    },

    listSessionAttachmentRows: sessionAttachmentRows,

    async downloadSessionAttachment(
      accountId,
      sessionId,
      attachmentId,
      signal,
    ) {
      // Deliberately not `coreFetch`: the attachment bytes are proxied through
      // to the browser as a stream rather than parsed as JSON, exactly like
      // `downloadSessionFile`.
      const response = await fetch(
        `${baseUrl}${sessionAttachmentsPath(accountId, sessionId)}/${encodeURIComponent(attachmentId)}/content`,
        {
          method: 'GET',
          headers: { ...baseHeaders(), accept: 'application/octet-stream' },
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (!response.ok) throw await toApiError(response);
      return response;
    },

    async listSessionDeliverables(accountId, sessionId, opts) {
      const params = new URLSearchParams();
      if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
      if (opts?.cursor !== undefined) params.set('cursor', opts.cursor);
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const body = await coreFetch<unknown>(
        'GET',
        `${sessionDeliverablesPath(accountId, sessionId)}${query}`,
        opts?.signal === undefined ? undefined : { signal: opts.signal },
      );
      if (
        typeof body !== 'object' ||
        body === null ||
        !('deliverables' in body) ||
        !Array.isArray(body.deliverables) ||
        !('nextCursor' in body) ||
        (body.nextCursor !== null && typeof body.nextCursor !== 'string')
      ) {
        throw new CoreApiError(
          502,
          'agentic-core returned an unreadable session deliverable page',
          CORE_CONTRACT_VIOLATION,
        );
      }
      const deliverables = body.deliverables.map((row) =>
        orThrow(
          parseCoreSessionDeliverable(row, { accountId, sessionId }),
          'session deliverable',
        ),
      );
      return { deliverables, nextCursor: body.nextCursor };
    },

    async downloadSessionDeliverable(
      accountId,
      sessionId,
      deliverableId,
      signal,
    ) {
      const response = await fetch(
        `${baseUrl}${sessionDeliverablesPath(accountId, sessionId)}/${encodeURIComponent(deliverableId)}/content`,
        {
          method: 'GET',
          headers: { ...baseHeaders(), accept: 'application/octet-stream' },
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (!response.ok) throw await toApiError(response);
      return response;
    },

    async deleteAgentSession(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'DELETE',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}`,
        { signal: options?.signal },
      );
      const parsed = z
        .object({
          '@type': z.literal('agent_session_deleted'),
          id: z.literal(sessionId),
          complete: z.boolean(),
        })
        .safeParse(body);
      if (!parsed.success)
        throw new CoreApiError(
          502,
          'Unreadable session deletion confirmation',
          CORE_CONTRACT_VIOLATION,
        );
      return { complete: parsed.data.complete };
    },
    async createRunSandbox(accountId, request, options) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/run-sandboxes`,
        {
          body: request,
          jsonContractLabel: 'run sandbox',
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreRunSandbox(body), 'run sandbox');
    },

    async openRunGitHubCredentials(accountId, sandboxId, request, options) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/run-sandboxes/${encodeURIComponent(sandboxId)}/github-credentials`,
        {
          body: request,
          jsonContractLabel: 'run GitHub credentials',
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(
        parseCoreRunGitHubCredentials(body),
        'run GitHub credentials',
      );
    },

    async closeRunGitHubCredentials(
      accountId,
      sandboxId,
      incarnationId,
      options,
    ) {
      await coreFetch<unknown>(
        'DELETE',
        `${accountPath(accountId)}/run-sandboxes/${encodeURIComponent(sandboxId)}/github-credentials?incarnationId=${encodeURIComponent(incarnationId)}`,
        options?.signal === undefined
          ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
          : { signal: options.signal },
      );
    },

    async deleteRunSandbox(accountId, sandboxId, options) {
      await coreFetch<unknown>(
        'DELETE',
        `${accountPath(accountId)}/run-sandboxes/${encodeURIComponent(sandboxId)}`,
        options?.signal === undefined
          ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
          : { signal: options.signal },
      );
    },

    async startSandboxProcess(accountId, sandboxId, request, options) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/processes`,
        {
          body: request,
          jsonContractLabel: 'sandbox process',
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxProcess(body), 'sandbox process');
    },

    async getSandboxProcess(accountId, sandboxId, processId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/processes/${encodeURIComponent(processId)}`,
        {
          jsonContractLabel: 'sandbox process',
          retryReadOnly: true,
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxProcess(body), 'sandbox process');
    },

    async listSandboxProcesses(accountId, sandboxId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/processes?limit=100${
          options?.cursor === undefined
            ? ''
            : `&cursor=${encodeURIComponent(options.cursor)}`
        }`,
        {
          jsonContractLabel: 'sandbox process',
          retryReadOnly: true,
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxProcessPage(body), 'sandbox process');
    },

    async stopSandboxProcess(accountId, sandboxId, processId, options) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/processes/${encodeURIComponent(processId)}/signal`,
        {
          body: { signal: 'TERM', reason: 'owner' },
          jsonContractLabel: 'sandbox process',
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxProcess(body), 'sandbox process');
    },

    async deleteSandbox(accountId, sandboxId, options) {
      const body = await coreFetch<unknown>(
        'DELETE',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}`,
        {
          signal: options?.signal,
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : {}),
        },
      );
      const parsed = z
        .object({
          '@type': z.literal('context_account_sandbox_delete_requested'),
          id: z.literal(sandboxId),
          complete: z.boolean(),
        })
        .safeParse(body);
      if (!parsed.success)
        throw new CoreApiError(
          502,
          'Unreadable sandbox deletion confirmation',
          CORE_CONTRACT_VIOLATION,
        );
      return { complete: parsed.data.complete };
    },
    async findAgentSessionByClientIdempotencyKey(accountId, key, options) {
      const query = new URLSearchParams({ clientIdempotencyKey: key });
      const body = await coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/lookup?${query}`,
        { signal: options?.signal },
      );
      const parsed = z
        .object({ id: z.string().min(1), deleted: z.boolean() })
        .safeParse(body);
      if (!parsed.success)
        throw new CoreApiError(
          502,
          'Unreadable session lookup',
          CORE_CONTRACT_VIOLATION,
        );
      return parsed.data;
    },

    async deleteSessionAttachment(accountId, sessionId, attachmentId, options) {
      await coreFetch(
        'DELETE',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
        options?.signal === undefined ? undefined : { signal: options.signal },
      );
    },

    async listWorkspaceFiles(accountId, workspaceId, opts) {
      const query = new URLSearchParams({ limit: String(opts?.limit ?? 100) });
      if (opts?.cursor !== undefined) query.set('cursor', opts.cursor);
      const body = await coreFetch<unknown>(
        'GET',
        `${workspaceFilesPath(accountId, workspaceId)}?${query}`,
        { signal: opts?.signal },
      );
      return orThrow(
        parseCoreWorkspaceFilePage(body, { accountId, workspaceId }),
        'workspace file page',
      );
    },
    async downloadWorkspaceFile(accountId, workspaceId, fileId, opts) {
      const query = new URLSearchParams();
      if (opts?.version !== undefined) query.set('version', opts.version);
      const response = await fetch(
        `${baseUrl}${workspaceFilesPath(accountId, workspaceId)}/${encodeURIComponent(fileId)}/content${query.size > 0 ? `?${query}` : ''}`,
        {
          method: 'GET',
          headers: { ...baseHeaders(), accept: 'application/octet-stream' },
          signal: opts?.signal,
        },
      );
      if (!response.ok) throw await toApiError(response);
      return response;
    },
    async uploadWorkspaceFile(accountId, workspaceId, body, meta) {
      const query = new URLSearchParams({
        filename: meta.filename,
        mediaType: meta.mediaType,
        contentSha256: meta.contentSha256,
        operationId: meta.operationId,
      });
      if (meta.expectedVersionId !== undefined)
        query.set('expectedVersionId', meta.expectedVersionId);
      const suffix =
        meta.replaceFileId === undefined
          ? 'upload'
          : `${encodeURIComponent(meta.replaceFileId)}/versions`;
      const raw = await coreRawFetch<unknown>(
        'POST',
        `${workspaceFilesPath(accountId, workspaceId)}/${suffix}?${query}`,
        body,
        {
          response: 'json',
          timeoutMs: CORE_ATTACHMENT_UPLOAD_TIMEOUT_MS,
          signal: meta.signal,
        },
      );
      return orThrow(
        parseCoreWorkspaceFile(raw, { accountId, workspaceId }),
        'workspace file',
      );
    },
    async removeWorkspaceFile(accountId, workspaceId, fileId, signal) {
      const response = await fetch(
        `${baseUrl}${workspaceFilesPath(accountId, workspaceId)}/${encodeURIComponent(fileId)}`,
        {
          method: 'DELETE',
          headers: baseHeaders(),
          signal: signal ?? AbortSignal.timeout(CORE_FETCH_DEFAULT_TIMEOUT_MS),
        },
      );
      if (!response.ok) throw await toApiError(response);
      await response.body?.cancel();
    },
    async adoptWorkspaceAttachments(accountId, workspaceId, body, signal) {
      const raw = await coreFetch<unknown>(
        'POST',
        `${workspaceFilesPath(accountId, workspaceId)}/adopt`,
        { body, signal },
      );
      if (
        typeof raw !== 'object' ||
        raw === null ||
        !('items' in raw) ||
        !Array.isArray(raw.items) ||
        Object.keys(raw).length !== 1
      )
        throw new CoreApiError(
          502,
          'agentic-core returned an unreadable workspace file list',
          CORE_CONTRACT_VIOLATION,
        );
      return raw.items.map((row: unknown) =>
        orThrow(
          parseCoreWorkspaceFile(row, { accountId, workspaceId }),
          'workspace file',
        ),
      );
    },
    async reconcileWorkspaceFiles(accountId, workspaceId, body, signal) {
      const raw = await coreFetch<unknown>(
        'POST',
        `${workspaceFilesPath(accountId, workspaceId)}/reconcile`,
        { body, signal },
      );
      return orThrow(
        parseCoreWorkspaceFilesRepair(raw),
        'workspace files repair',
      );
    },

    async createBillingProfile(accountId, input) {
      // NEW mode: Core creates the Vercel project itself and derives the AI
      // gateway credentials from it — no raw key on our side.
      const profile = await coreFetch<{ id: string }>(
        'POST',
        `/context-accounts/${encodeURIComponent(accountId)}/billing-profiles`,
        {
          body: {
            name: input.name,
            mode: 'NEW',
            provider: 'VERCEL',
            aiGatewayMode: 'VERCEL_PROJECT',
          },
        },
      );
      return { externalId: profile.id };
    },

    async listBillingProfiles(accountId) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/billing-profiles`,
      );
      return orThrow(parseCoreBillingProfiles(body), 'billing profile list');
    },

    async listSandboxTemplates(accountId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandbox-templates`,
        options?.signal === undefined ? undefined : { signal: options.signal },
      );
      return orThrow(parseCoreSandboxTemplates(body), 'sandbox template list');
    },

    async createSandboxTemplate(accountId, input, options) {
      // THE cloud sandbox spec, in one place: every workspace sandbox is cut
      // from this template, so the runtime/size/lifetime that used to be
      // repeated in each session's inline definition is stated once here.
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandbox-templates`,
        {
          body: sandboxTemplateBody(input),
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxTemplate(body), 'sandbox template');
    },

    async updateSandboxTemplate(accountId, templateId, input, options) {
      const body = await coreFetch<unknown>(
        'PATCH',
        `${accountPath(accountId)}/sandbox-templates/${encodeURIComponent(templateId)}`,
        {
          body: sandboxTemplateBody(input),
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxTemplate(body), 'sandbox template');
    },

    async getSandboxTemplate(accountId, templateId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandbox-templates/${encodeURIComponent(templateId)}`,
        {
          jsonContractLabel: 'sandbox template',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxTemplateDetail(body), 'sandbox template');
    },

    async createSandboxTemplateProject(accountId, templateId, input, options) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandbox-templates/${encodeURIComponent(templateId)}/projects`,
        {
          // Rebuilt rather than forwarded: Core rejects unknown body fields,
          // and a checkout/enabled override is not this call's to send.
          body: {
            contextAccountProjectId: input.contextAccountProjectId,
            subdirectoryName: input.subdirectoryName,
            sortOrder: input.sortOrder,
          },
          jsonContractLabel: 'sandbox template mount',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(
        parseCoreSandboxTemplateMount(body),
        'sandbox template mount',
      );
    },

    async replaceSandboxTemplateProjectSetupCommands(
      accountId,
      templateId,
      mountId,
      commands,
      options,
    ) {
      return replaceTemplateProjectCommands(
        'setup-commands',
        accountId,
        templateId,
        mountId,
        commands,
        options,
      );
    },

    async replaceSandboxTemplateProjectTeardownCommands(
      accountId,
      templateId,
      mountId,
      commands,
      options,
    ) {
      return replaceTemplateProjectCommands(
        'teardown-commands',
        accountId,
        templateId,
        mountId,
        commands,
        options,
      );
    },

    async listSandboxUsage(accountId, options) {
      const query =
        options?.finalizedWithinHours === undefined
          ? ''
          : `?finalizedWithinHours=${encodeURIComponent(String(options.finalizedWithinHours))}`;
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandboxes/usage${query}`,
        { signal: AbortSignal.timeout(10_000) },
      );
      return orThrow(parseCoreSandboxUsageList(body), 'sandbox usage list');
    },

    async createSandbox(accountId, input, options) {
      // DEFERRED by default: the sandbox row (and its id) exist the moment
      // this returns, but nothing is materialized — and so nothing is billed —
      // until the session's first message makes Core `ensure` it. A workspace
      // whose chats are opened and never used therefore costs nothing. Callers
      // who WANT the VM standing before that first message (the eager mint at
      // workspace creation, REG-2884) opt into IMMEDIATE explicitly.
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandboxes`,
        {
          body: {
            name: input.name,
            contextAccountSandboxTemplateId: input.sandboxTemplateId,
            launchMode: input.launchMode ?? 'DEFERRED',
            ...(input.workspaceRuntime === undefined
              ? {}
              : { workspaceRuntime: input.workspaceRuntime }),
            // Core rejects unknown body fields, so the key is only present
            // when the caller actually declares ports.
            ...(input.ports === undefined ? {} : { ports: [...input.ports] }),
            // Same rule for the worktree fields, and appended last so a create
            // that states neither serializes byte-for-byte as it always has.
            ...(input.projectCheckoutOverrides === undefined
              ? {}
              : {
                  projectCheckoutOverrides:
                    input.projectCheckoutOverrides.map(checkoutOverrideBody),
                }),
            ...(input.envPlaintext === undefined
              ? {}
              : { envPlaintext: { ...input.envPlaintext } }),
          },
          jsonContractLabel: 'sandbox',
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandbox(body), 'sandbox');
    },

    async listSandboxes(accountId) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandboxes`,
        { jsonContractLabel: 'sandbox list' },
      );
      return orThrow(parseCoreSandboxList(body), 'sandbox list');
    },

    async updateSandboxPorts(accountId, sandboxId, ports, options) {
      const body = await coreFetch<unknown>(
        'PATCH',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}`,
        {
          body: { ports: ports === null ? null : [...ports] },
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandbox(body), 'sandbox');
    },

    async retrySandboxProjectSetup(
      accountId,
      sandboxId,
      mountId,
      key,
      expectedProviderSessionId,
      options,
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/project-mounts/${encodeURIComponent(mountId)}/setup`,
        {
          body: { key, expectedProviderSessionId },
          jsonContractLabel: 'sandbox detail',
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxDetail(body), 'sandbox setup retry');
    },

    async cancelSandboxProjectSetup(
      accountId,
      sandboxId,
      mountId,
      key,
      expectedProviderSessionId,
      options,
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/project-mounts/${encodeURIComponent(mountId)}/setup/cancel`,
        {
          body: { key, expectedProviderSessionId },
          jsonContractLabel: 'sandbox detail',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(
        parseCoreSandboxDetail(body),
        'sandbox setup cancellation',
      );
    },

    async getSandbox(accountId, sandboxId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}`,
        {
          jsonContractLabel: 'sandbox detail',
          ...(options?.signal === undefined
            ? { timeoutMs: CORE_SANDBOX_PROVISION_TIMEOUT_MS }
            : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxDetail(body), 'sandbox detail');
    },

    async stopSandbox(accountId, sandboxId, options) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/stop`,
        {
          jsonContractLabel: 'sandbox stop result',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(
        parseCoreSandboxStopRequested(body),
        'sandbox stop result',
      );
    },

    async teardownSandbox(accountId, sandboxId, idempotencyKey, options) {
      const body = await coreFetch<unknown>(
        'POST',
        withQuery(
          `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/teardown`,
          { archiveFenceId: options?.archiveFenceId },
        ),
        {
          headers: { 'idempotency-key': idempotencyKey },
          jsonContractLabel: 'sandbox teardown result',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreSandboxTeardown(body), 'sandbox teardown result');
    },

    async acquireSandboxArchiveFence(accountId, sandboxId, fenceId) {
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/archive-fence`,
        { body: { fenceId }, jsonContractLabel: 'sandbox archive fence' },
      );
      return orThrow(
        parseCoreSandboxArchiveFence(body, fenceId),
        'sandbox archive fence',
      );
    },

    async getSandboxArchiveFence(accountId, sandboxId, fenceId) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/archive-fence/${encodeURIComponent(fenceId)}`,
        { jsonContractLabel: 'sandbox archive fence' },
      );
      return orThrow(
        parseCoreSandboxArchiveFence(body, fenceId),
        'sandbox archive fence',
      );
    },

    async releaseSandboxArchiveFence(accountId, sandboxId, fenceId) {
      // 204 has no body for `coreFetch` to decode.
      const response = await fetch(
        `${baseUrl}${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/archive-fence/${encodeURIComponent(fenceId)}`,
        {
          method: 'DELETE',
          headers: baseHeaders(),
          signal: AbortSignal.timeout(CORE_FETCH_DEFAULT_TIMEOUT_MS),
        },
      );
      if (!response.ok) throw await toApiError(response);
      await response.body?.cancel();
    },

    async claimSandboxMembershipOperation(accountId, sandboxId, claim) {
      const body = await coreFetch<unknown>(
        'POST',
        membershipPath(accountId, sandboxId),
        {
          body: {
            idempotencyKey: claim.idempotencyKey,
            expectedMountIds: [...claim.expectedMountIds],
            additions: claim.additions.map((addition) => ({
              projectId: addition.projectId,
              ...(addition.templateProjectId === undefined
                ? {}
                : { templateProjectId: addition.templateProjectId }),
              mountPath: addition.mountPath,
              checkout: { ...addition.checkout },
            })),
            commitDigest: claim.commitDigest,
            cancelDigest: claim.cancelDigest,
          },
          jsonContractLabel: 'sandbox membership operation',
        },
      );
      return orThrow(
        parseCoreSandboxMembershipOperation(body, { sandboxId }),
        'sandbox membership operation',
      );
    },

    async getSandboxMembershipOperation(accountId, sandboxId, operationId) {
      const body = await coreFetch<unknown>(
        'GET',
        membershipPath(accountId, sandboxId, operationId),
        { jsonContractLabel: 'sandbox membership operation' },
      );
      return orThrow(
        parseCoreSandboxMembershipOperation(body, { sandboxId, operationId }),
        'sandbox membership operation',
      );
    },

    async finalizeSandboxMembershipOperation(
      accountId,
      sandboxId,
      operationId,
      commitSecret,
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${membershipPath(accountId, sandboxId, operationId)}/finalize`,
        {
          body: { commitSecret },
          jsonContractLabel: 'sandbox membership operation',
        },
      );
      return orThrow(
        parseCoreSandboxMembershipOperation(body, { sandboxId, operationId }),
        'sandbox membership operation',
      );
    },

    async cancelSandboxMembershipOperation(
      accountId,
      sandboxId,
      operationId,
      input,
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${membershipPath(accountId, sandboxId, operationId)}/cancel`,
        {
          body: {
            cancelSecret: input.cancelSecret,
            ...(input.thenDelete === undefined
              ? {}
              : { thenDelete: input.thenDelete }),
          },
          jsonContractLabel: 'sandbox membership operation',
        },
      );
      return orThrow(
        parseCoreSandboxMembershipOperation(body, { sandboxId, operationId }),
        'sandbox membership operation',
      );
    },

    async retrySandboxMembershipOperation(accountId, sandboxId, operationId) {
      const body = await coreFetch<unknown>(
        'POST',
        `${membershipPath(accountId, sandboxId, operationId)}/retry`,
        { jsonContractLabel: 'sandbox membership operation' },
      );
      return orThrow(
        parseCoreSandboxMembershipOperation(body, { sandboxId, operationId }),
        'sandbox membership operation',
      );
    },

    async cancelSandboxCommand(accountId, sandboxId, commandId) {
      await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}/cancel`,
        { jsonContractLabel: 'sandbox command' },
      );
    },

    async getSandboxCommand(accountId, sandboxId, commandId) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}`,
        { jsonContractLabel: 'sandbox command' },
      );
      return orThrow(parseCoreSandboxCommand(body), 'sandbox command');
    },

    async startAgentSession(accountId, input, idempotencyKey) {
      // No approval policy/callback is sent: the runner drops the AI-SDK
      // `needsApproval` hooks on bash/write, so approval-gated mutations run
      // unconfirmed. Adjudicated for agentic-core#219 — the Coding Agent ships
      // the same toolset and the sandbox is the containment boundary — and
      // tracked as REG-2789. The surface stays behind `canopy-cloud-agents`
      // until that lands, when the client-side approval route joins it.
      const body: Record<string, unknown> = {
        agentDefinitionId: input.agentDefinitionId,
        contextAccountBillingProfileId: input.contextAccountBillingProfileId,
        mode: 'INTERACTIVE',
        // Always an ATTACH. The workspace owns its sandbox and binds it before
        // the first chat's session is created, so there is no longer an inline
        // branch: a session that provisioned its own sandbox would be a chat on
        // a filesystem none of its siblings can see. REG-2793 requires every
        // session sharing a sandbox to opt into shared access, hence
        // `accessMode`.
        sandboxDefinitions: [
          {
            key: CLOUD_SANDBOX_KEY,
            launchMode: 'IMMEDIATE',
            contextAccountSandboxId: input.attachSandboxId,
            accessMode: 'SHARED',
          },
        ],
        defaultSandboxKey: CLOUD_SANDBOX_KEY,
      };
      if (input.protocolVersion === 2) body.protocolVersion = 2;
      if (input.billingOwnerEmail !== undefined) {
        body.billingOwnerEmail = input.billingOwnerEmail;
      }
      if (input.billingOwnerExternalId !== undefined) {
        body.billingOwnerExternalId = input.billingOwnerExternalId;
      }
      if (input.billingAccountExternalId !== undefined) {
        body.billingAccountExternalId = input.billingAccountExternalId;
      }
      if (input.title !== undefined) body.title = input.title;
      // Session-only by Core contract. Keep this out of `applyCoreTurnConfig`,
      // which is shared with `postMessage` and must never put start-only fields
      // onto message bodies.
      if (input.customInstructions !== undefined) {
        body.customInstructions = input.customInstructions;
      }
      if (input.egressAllowedHosts !== undefined)
        body.egressAllowedHosts = [...input.egressAllowedHosts];
      if (input.managedDelegation === true) body.managedDelegation = true;
      applyCoreTurnConfig(body, input);
      return coreFetch<StartSessionResult>('POST', sessionsPath(accountId), {
        body,
        headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {},
      });
    },

    async getAgentConversationReadiness(accountId) {
      const body = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/agent-conversation-readiness`,
      );
      return orThrow(
        parseCoreAgentConversationReadiness(body),
        'agent conversation readiness',
      );
    },

    getAgentConversationCapabilities: conversationCapabilities,

    async forkAgentSession(accountId, sessionId, input, idempotencyKey) {
      return coreFetch<ForkSessionResult>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/fork`,
        {
          body: input,
          headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {},
        },
      );
    },

    async getAgentSession(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}`,
        options?.signal === undefined ? undefined : { signal: options.signal },
      );
      return orThrow(parseCoreSessionDetail(body), 'session detail');
    },

    async indexSessionFiles(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(`${sessionFilesPath(accountId, sessionId)}/index`, options),
        { retryReadOnly: options.wake === false },
      );
      return orThrow(parseCoreSessionFileIndex(body), 'session file index');
    },

    async searchSessionFiles(accountId, sessionId, input) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionFilesPath(accountId, sessionId)}/search`,
        // No transport retry: a continuation claims its cursor on arrival.
        { body: input },
      );
      return orThrow(
        parseCoreSessionFileSearchPage(body),
        'session file search',
      );
    },

    async getAgentConversation(accountId, sessionId, options) {
      const { signal, agentTasks, ...query } = options ?? {};
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(
          `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/conversation`,
          query,
        ),
        {
          headers: conversationCapabilityHeaders(agentTasks),
          ...(signal === undefined ? {} : { signal }),
        },
      );
      return options?.cursor === undefined
        ? conversationOrThrow(
            parseConversationSnapshot,
            body,
            'conversation snapshot',
          )
        : conversationOrThrow(
            parseConversationHistoryPage,
            body,
            'conversation history page',
          );
    },

    async postAgentConversationTurn(accountId, sessionId, input, options) {
      const body = await postSessionMessage(
        accountId,
        sessionId,
        { protocolVersion: 2, ...input },
        options,
      );
      const receipt = conversationOrThrow(
        parseConversationAcceptedTurn,
        body,
        'conversation accepted turn',
      );
      if (
        receipt.sessionId !== sessionId ||
        receipt.turn.clientRequestId !== input.clientRequestId ||
        receipt.turn.userMessageId !== receipt.message.id ||
        receipt.message.role !== 'USER' ||
        receipt.message.clientRequestId !== input.clientRequestId ||
        receipt.message.turnId !== receipt.turn.turnId
      ) {
        return conversationContractViolation(
          'agentic-core returned an accepted turn with mismatched request identities',
        );
      }
      return receipt;
    },

    async queuedTurnEditHold(accountId, sessionId, turnId, input) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/queued/hold/${input.operation}`,
        {
          body:
            input.operation === 'acquire'
              ? { clientKey: input.clientKey }
              : { holdId: input.holdId },
        },
      );
      const receipt =
        input.operation === 'release'
          ? conversationOrThrow(
              parseQueuedTurnEditHoldReleaseReceipt,
              body,
              'queued edit hold release receipt',
            )
          : conversationOrThrow(
              parseQueuedTurnEditHoldReceipt,
              body,
              'queued edit hold receipt',
            );
      if (
        receipt.sessionId !== sessionId ||
        receipt.turnId !== turnId ||
        (input.operation === 'renew' &&
          (!('holdId' in receipt) || receipt.holdId !== input.holdId))
      ) {
        throw new CoreApiError(
          502,
          'agentic-core returned a different queued edit hold binding',
          CORE_CONTRACT_VIOLATION,
        );
      }
      return receipt;
    },

    async fenceConversationCommand(accountId, sessionId, clientRequestId) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/conversation/fences`,
        { body: { clientRequestId } },
      );
      const receipt = conversationOrThrow(
        parseConversationCommandFenceReceipt,
        body,
        'conversation command fence',
      );
      if (
        receipt.sessionId !== sessionId ||
        receipt.clientRequestId !== clientRequestId
      ) {
        throw new CoreApiError(
          502,
          'agentic-core returned a different conversation command fence',
          CORE_CONTRACT_VIOLATION,
        );
      }
      return receipt;
    },

    async commandAgentConversationTurn(
      accountId,
      sessionId,
      turnId,
      operation,
      input,
      options,
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/queued/${operation}`,
        {
          body: input,
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      const receipt = conversationOrThrow(
        parseConversationCommandReceipt,
        body,
        'conversation command receipt',
      );
      const expectedKind =
        operation === 'edit'
          ? 'edited'
          : operation === 'cancel'
            ? 'cancelled'
            : 'promoted';
      if (
        receipt.commandId !== input.commandId ||
        receipt.kind !== expectedKind ||
        (receipt.kind === 'promoted'
          ? receipt.turns.length > 0 && receipt.turns[0]?.turnId !== turnId
          : receipt.turn.turnId !== turnId) ||
        (receipt.kind === 'edited' &&
          (receipt.message.id !== receipt.turn.userMessageId ||
            receipt.message.role !== 'USER' ||
            receipt.message.clientRequestId !== receipt.turn.clientRequestId ||
            receipt.message.turnId !== receipt.turn.turnId))
      ) {
        return conversationContractViolation(
          'agentic-core returned a receipt with mismatched command identities',
        );
      }
      return receipt;
    },

    async listSessionFiles(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(sessionFilesPath(accountId, sessionId), options),
        { retryReadOnly: options.wake === false },
      );
      return orThrow(parseCoreSessionFileListing(body), 'session file listing');
    },

    async readSessionFile(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(`${sessionFilesPath(accountId, sessionId)}/content`, options),
        { retryReadOnly: options.wake === false },
      );
      return orThrow(parseCoreSessionFileContent(body), 'session file content');
    },

    async downloadSessionFile(accountId, sessionId, options, signal) {
      // Deliberately not `coreFetch`: that helper parses JSON and would buffer
      // a 100 MiB body. The download hop hands the caller the live response so
      // the bytes stay a stream from the sandbox to the browser.
      const response = await fetchWithConnectRetry(
        `${baseUrl}${withQuery(`${sessionFilesPath(accountId, sessionId)}/download`, options)}`,
        {
          method: 'GET',
          headers: { ...baseHeaders(), accept: 'application/octet-stream' },
          ...(signal === undefined ? {} : { signal }),
        },
        options.wake === false,
      );
      if (!response.ok) throw await toApiError(response);
      return response;
    },

    async writeSessionFile(accountId, sessionId, input, options) {
      const body = await coreFetch<unknown>(
        'PUT',
        withQuery(sessionFilesPath(accountId, sessionId), {
          key: options?.key,
          wake: options?.wake,
        }),
        { body: input },
      );
      return orThrow(
        parseCoreSessionFileWriteResult(body),
        'session file write result',
      );
    },

    async mkdirSessionPath(accountId, sessionId, input, options) {
      const body = await coreFetch<unknown>(
        'POST',
        withQuery(`${sessionFilesPath(accountId, sessionId)}/mkdir`, {
          key: options?.key,
          wake: options?.wake,
        }),
        { body: input },
      );
      return orThrow(parseCoreSessionPathMutationResult(body), 'mkdir result');
    },

    async deleteSessionPath(accountId, sessionId, input, options) {
      const body = await coreFetch<unknown>(
        'POST',
        withQuery(`${sessionFilesPath(accountId, sessionId)}/delete`, {
          key: options?.key,
          wake: options?.wake,
        }),
        { body: input },
      );
      return orThrow(parseCoreSessionPathMutationResult(body), 'delete result');
    },

    async renameSessionPath(accountId, sessionId, input, options) {
      const body = await coreFetch<unknown>(
        'POST',
        withQuery(`${sessionFilesPath(accountId, sessionId)}/rename`, {
          key: options?.key,
          wake: options?.wake,
        }),
        { body: input },
      );
      return orThrow(parseCoreSessionPathMutationResult(body), 'rename result');
    },

    async openSessionTerminal(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'POST',
        withQuery(`${sessionTerminalPath(accountId, sessionId)}/sessions`, {
          key: options?.key,
          wake: options?.wake,
        }),
        { jsonContractLabel: 'terminal session' },
      );
      return orThrow(parseCoreSessionTerminalSession(body), 'terminal session');
    },

    async keepaliveSessionTerminal(accountId, sessionId, input, options) {
      const body = await coreFetch<unknown>(
        'POST',
        withQuery(`${sessionTerminalPath(accountId, sessionId)}/keepalive`, {
          key: options?.key,
        }),
        { body: input, jsonContractLabel: 'terminal keepalive' },
      );
      return orThrow(
        parseCoreSessionTerminalKeepalive(body),
        'terminal keepalive',
      );
    },

    async createSessionTerminal(accountId, sessionId, input, options) {
      const body = await coreFetch<unknown>(
        'POST',
        withQuery(sessionTerminalsPath(accountId, sessionId), {
          key: options?.key,
          wake: options?.wake,
        }),
        { body: input, jsonContractLabel: 'terminal' },
      );
      return orThrow(parseCoreSessionTerminalCreated(body), 'terminal');
    },

    async listSessionTerminals(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(sessionTerminalsPath(accountId, sessionId), {
          key: options?.key,
        }),
        { jsonContractLabel: 'terminal list' },
      );
      return orThrow(parseCoreSessionTerminalList(body), 'terminal list');
    },

    async getSessionTerminal(accountId, sessionId, terminalId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(durableTerminalPath(accountId, sessionId, terminalId), {
          key: options?.key,
        }),
        { jsonContractLabel: 'terminal' },
      );
      return orThrow(parseCoreSessionTerminal(body), 'terminal');
    },

    async attachSessionTerminal(accountId, sessionId, terminalId, options) {
      const body = await coreFetch<unknown>(
        'POST',
        withQuery(
          `${durableTerminalPath(accountId, sessionId, terminalId)}/attach`,
          { key: options?.key, wake: options?.wake },
        ),
        { jsonContractLabel: 'terminal attach' },
      );
      return orThrow(parseCoreSessionTerminalAttach(body), 'terminal attach');
    },

    async killSessionTerminal(accountId, sessionId, terminalId, options) {
      const body = await coreFetch<unknown>(
        'DELETE',
        withQuery(durableTerminalPath(accountId, sessionId, terminalId), {
          key: options?.key,
        }),
        { jsonContractLabel: 'terminal' },
      );
      return orThrow(parseCoreSessionTerminal(body), 'terminal');
    },

    async cancelAgentSession(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/cancel`,
        { signal: options?.signal },
      );
      return orThrow(
        parseCoreSessionCancellation(body),
        'session cancellation',
      );
    },

    async interruptAgentSessionTurn(
      accountId,
      sessionId,
      turnId,
      reason = 'user',
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(
          sessionId,
        )}/turns/${encodeURIComponent(turnId)}/interrupt`,
        { body: { reason } },
      );
      const parsed = agentTurnInterruptResultSchema.safeParse(body);
      if (!parsed.success) {
        throw new CoreApiError(
          502,
          `agentic-core returned an unreadable turn interrupt result: ${z.prettifyError(parsed.error)}`,
          CORE_CONTRACT_VIOLATION,
        );
      }
      return parsed.data;
    },

    async getAgentTaskControls(accountId, sessionId) {
      const body = await coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}`,
        {
          headers: ANNOUNCED_CONVERSATION_CAPABILITIES,
          jsonContractLabel: 'session detail',
        },
      );
      return parseCoreAgentTaskControls(body);
    },

    async extendBackgroundWork(accountId, sessionId) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(
          sessionId,
        )}/background-work/extend`,
        {
          body: {},
          headers: ANNOUNCED_CONVERSATION_CAPABILITIES,
          jsonContractLabel: 'background work extend',
        },
      );
      const work = parseCoreBackgroundWork(body);
      if (work === undefined) {
        throw new CoreApiError(
          502,
          'agentic-core returned an unreadable background work report',
          CORE_CONTRACT_VIOLATION,
        );
      }
      return work;
    },

    async stopAgentTask(accountId, sessionId, taskId) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(
          sessionId,
        )}/tasks/${encodeURIComponent(taskId)}/stop`,
        {
          body: { reason: 'user' },
          headers: ANNOUNCED_CONVERSATION_CAPABILITIES,
          jsonContractLabel: 'task stop',
        },
      );
      const receipt = parseCoreAgentTaskStopReceipt(body);
      if (receipt === undefined || receipt.taskId !== taskId) {
        throw new CoreApiError(
          502,
          'agentic-core returned an unreadable task stop receipt',
          CORE_CONTRACT_VIOLATION,
        );
      }
      return receipt;
    },

    async stopAllAgentTasks(accountId, sessionId) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/tasks/stop-all`,
        {
          body: { scope: 'background', reason: 'user' },
          headers: ANNOUNCED_CONVERSATION_CAPABILITIES,
          jsonContractLabel: 'task stop-all',
        },
      );
      const receipt = parseCoreAgentTaskStopAllReceipt(body);
      if (receipt === undefined) {
        throw new CoreApiError(
          502,
          'agentic-core returned an unreadable stop-all receipt',
          CORE_CONTRACT_VIOLATION,
        );
      }
      return receipt;
    },

    async createAgentDelegation(accountId, parentSessionId, input) {
      const body = await coreFetch<unknown>(
        'POST',
        sessionDelegationsPath(accountId, parentSessionId),
        { body: input, jsonContractLabel: 'delegation' },
      );
      return orThrow(parseCoreDelegationSnapshot(body), 'delegation');
    },

    async lookupAgentDelegation(accountId, parentSessionId, clientKey) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(
          `${sessionDelegationsPath(accountId, parentSessionId)}/lookup`,
          { clientKey },
        ),
        { jsonContractLabel: 'delegation lookup' },
      );
      return orThrow(parseCoreDelegationLookup(body), 'delegation lookup');
    },

    async getAgentDelegation(accountId, parentSessionId, delegationId) {
      const body = await coreFetch<unknown>(
        'GET',
        `${sessionDelegationsPath(accountId, parentSessionId)}/${encodeURIComponent(delegationId)}`,
        { jsonContractLabel: 'delegation' },
      );
      return orThrow(parseCoreDelegationSnapshot(body), 'delegation');
    },

    async activateAgentDelegation(
      accountId,
      parentSessionId,
      delegationId,
      clientKey,
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionDelegationsPath(accountId, parentSessionId)}/${encodeURIComponent(delegationId)}/activate`,
        { body: { clientKey }, jsonContractLabel: 'delegation' },
      );
      return orThrow(parseCoreDelegationSnapshot(body), 'delegation');
    },

    async closeAgentDelegation(accountId, parentSessionId, clientKey) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionDelegationsPath(accountId, parentSessionId)}/close`,
        {
          body: { clientKey, reason: 'canopy_sweep' },
          jsonContractLabel: 'delegation close',
        },
      );
      return orThrow(parseCoreDelegationClose(body), 'delegation close');
    },

    async listAgentDelegations(accountId, parentSessionId, query) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(sessionDelegationsPath(accountId, parentSessionId), {
          underDelegationId: query.underDelegationId,
          includeClosed: query.includeClosed,
          cursor: query.cursor,
          limit: query.limit,
        }),
        { jsonContractLabel: 'delegation list' },
      );
      return orThrow(parseCoreDelegationList(body), 'delegation list');
    },

    async messageAgentDelegation(
      accountId,
      parentSessionId,
      delegationId,
      kind,
      input,
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionDelegationsPath(accountId, parentSessionId)}/${encodeURIComponent(delegationId)}/${kind === 'steer' ? 'steer' : 'messages'}`,
        { body: input, jsonContractLabel: 'delegation message' },
      );
      return orThrow(
        parseCoreDelegationMessageReceipt(body),
        'delegation message',
      );
    },

    async interruptAgentDelegation(accountId, parentSessionId, delegationId) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionDelegationsPath(accountId, parentSessionId)}/${encodeURIComponent(delegationId)}/interrupt`,
        { body: {}, jsonContractLabel: 'delegation' },
      );
      return orThrow(parseCoreDelegationSnapshot(body), 'delegation');
    },

    async stopAgentDelegation(
      accountId,
      parentSessionId,
      delegationId,
      reason,
    ) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionDelegationsPath(accountId, parentSessionId)}/${encodeURIComponent(delegationId)}/stop`,
        { body: { reason }, jsonContractLabel: 'delegation stop' },
      );
      return orThrow(parseCoreDelegationStop(body), 'delegation stop');
    },

    async readAgentDelegationResult(
      accountId,
      parentSessionId,
      delegationId,
      query,
    ) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(
          `${sessionDelegationsPath(accountId, parentSessionId)}/${encodeURIComponent(delegationId)}/results`,
          {
            resultIndex: query.resultIndex,
            offset: query.offset,
            limit: query.limit,
          },
        ),
        { jsonContractLabel: 'delegation result' },
      );
      return orThrow(parseCoreDelegationResultPage(body), 'delegation result');
    },

    async requestAgentDelegationSteering(accountId, childSessionId, input) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionDelegationsPath(accountId, childSessionId)}/steering-requests`,
        { body: input, jsonContractLabel: 'delegation steering request' },
      );
      return orThrow(
        parseCoreDelegationSteeringReceipt(body),
        'delegation steering request',
      );
    },

    async listAgentSessionInteractions(accountId, sessionId, status) {
      const query = status ? `?status=${encodeURIComponent(status)}` : '';
      const body = await coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/interactions${query}`,
        { jsonContractLabel: 'session interactions' },
      );
      const interactions = parseCoreAgentSessionInteractions(body);
      if (!interactions) {
        throw new CoreApiError(
          502,
          'agentic-core returned unreadable session interactions',
          CORE_CONTRACT_VIOLATION,
        );
      }
      return interactions;
    },

    async respondToAgentSessionInteraction(
      accountId,
      sessionId,
      interactionId,
      payload,
    ) {
      await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(
          sessionId,
        )}/interactions/${encodeURIComponent(interactionId)}/respond`,
        { body: { payload }, jsonContractLabel: 'interaction response' },
      );
    },

    async submitAgentSessionSecrets(
      accountId,
      sessionId,
      interactionId,
      submission,
    ) {
      // No transport retry: Core's own replay by submissionId is the retry.
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(
          sessionId,
        )}/interactions/${encodeURIComponent(interactionId)}/secrets`,
        {
          body: submission,
          jsonContractLabel: 'secret submission',
        },
      );
      const result = parseCoreSecretSubmitResult(body);
      if (result === undefined)
        throw new CoreApiError(
          502,
          'agentic-core returned an unreadable secret submission result',
          CORE_CONTRACT_VIOLATION,
        );
      return result;
    },

    async listAgentSessionSecrets(accountId, sessionId) {
      const body = await coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/secrets`,
        { retryReadOnly: true, jsonContractLabel: 'session secrets' },
      );
      const secrets = parseCoreSessionSecrets(body);
      if (secrets === undefined)
        throw new CoreApiError(
          502,
          'agentic-core returned unreadable session secrets',
          CORE_CONTRACT_VIOLATION,
        );
      return secrets;
    },

    async revokeAgentSessionSecret(accountId, sessionId, name) {
      // Core answers 204: no body for `coreFetch` to decode.
      const response = await fetch(
        `${baseUrl}${sessionsPath(accountId)}/${encodeURIComponent(
          sessionId,
        )}/secrets/${encodeURIComponent(name)}`,
        {
          method: 'DELETE',
          headers: baseHeaders(),
          signal: AbortSignal.timeout(CORE_FETCH_DEFAULT_TIMEOUT_MS),
        },
      );
      if (!response.ok) throw await toApiError(response);
      await response.body?.cancel();
    },

    async resumeAgentSessionWakes(accountId, sessionId) {
      const body = await coreFetch<unknown>(
        'POST',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/wake/resume`,
        {
          body: { reason: 'user' },
          headers: ANNOUNCED_CONVERSATION_CAPABILITIES,
          jsonContractLabel: 'wake resume',
        },
      );
      if (
        typeof body !== 'object' ||
        body === null ||
        !('wakeParked' in body) ||
        body.wakeParked !== null
      ) {
        throw new CoreApiError(
          502,
          'agentic-core returned an unreadable wake resume receipt',
          CORE_CONTRACT_VIOLATION,
        );
      }
    },

    async getSessionGitStatus(accountId, sessionId, query, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(sessionGitPath(accountId, sessionId, 'status'), {
          key: query.key,
          wake: query.wake,
          repoId: query.repoId,
          archiveFenceId: query.archiveFenceId,
        }),
        {
          jsonContractLabel: 'session git status',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreGitStatus(body), 'session git status');
    },

    async getSessionGitChanges(accountId, sessionId, query) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(sessionGitPath(accountId, sessionId, 'changes'), {
          key: query.key,
          wake: query.wake,
          repoId: query.repoId,
          scope: query.scope,
        }),
        { jsonContractLabel: 'session git changes' },
      );
      return orThrow(parseCoreGitChanges(body), 'session git changes');
    },

    async getSessionGitChangeSet(accountId, sessionId, query, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(sessionGitPath(accountId, sessionId, 'changes'), {
          key: query.key,
          wake: query.wake,
          repoId: query.repoId,
          scope: query.scope,
          base: query.base,
        }),
        {
          jsonContractLabel: 'session git changes',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreGitChangeSet(body), 'session git changes');
    },

    async getSessionGitDiff(accountId, sessionId, query, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(sessionGitPath(accountId, sessionId, 'diff'), {
          key: query.key,
          wake: query.wake,
          repoId: query.repoId,
          scope: query.scope,
          base: query.base,
          path: query.path,
        }),
        {
          jsonContractLabel: 'session git diff',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreGitDiff(body), 'session git diff');
    },

    async postSessionGitCheckpoint(
      accountId,
      sessionId,
      idempotencyKey,
      body,
      query,
    ) {
      return postSessionGitMutation(
        accountId,
        sessionId,
        'checkpoint',
        idempotencyKey,
        {
          repoId: body.repoId,
          expectedHeadSha: body.expectedHeadSha,
          expectedBranch: body.expectedBranch,
          ...(body.expectedGeneration === undefined
            ? {}
            : { expectedGeneration: body.expectedGeneration }),
        },
        query,
      );
    },

    async postSessionGitRestoreCheckpoint(
      accountId,
      sessionId,
      idempotencyKey,
      body,
      query,
    ) {
      return postSessionGitMutation(
        accountId,
        sessionId,
        'restore-checkpoint',
        idempotencyKey,
        {
          repoId: body.repoId,
          expectedHeadSha: body.expectedHeadSha,
          expectedBranch: body.expectedBranch,
          expectedCheckpointSha: body.expectedCheckpointSha,
          sourceSandboxId: body.sourceSandboxId,
        },
        query,
      );
    },

    async postSessionGitBranchRename(
      accountId,
      sessionId,
      idempotencyKey,
      body,
      query,
    ) {
      return postSessionGitMutation(
        accountId,
        sessionId,
        'branch',
        idempotencyKey,
        {
          repoId: body.repoId,
          expectedBranch: body.expectedBranch,
          expectedHeadSha: body.expectedHeadSha,
          name: body.name,
          onlyIfUnpublished: body.onlyIfUnpublished,
        },
        query,
      );
    },

    async postSessionGitFetch(
      accountId,
      sessionId,
      idempotencyKey,
      body,
      query,
    ) {
      return postSessionGitMutation(
        accountId,
        sessionId,
        'fetch',
        idempotencyKey,
        { repoId: body.repoId, expectedGeneration: body.expectedGeneration },
        query,
      );
    },

    async postSessionGitCommit(
      accountId,
      sessionId,
      idempotencyKey,
      body,
      query,
    ) {
      return postSessionGitMutation(
        accountId,
        sessionId,
        'commit',
        idempotencyKey,
        {
          repoId: body.repoId,
          expectedHeadSha: body.expectedHeadSha,
          expectedBranch: body.expectedBranch,
          message: body.message,
          all: body.all,
          author: { name: body.author.name, email: body.author.email },
          allowActiveTurn: body.allowActiveTurn,
        },
        query,
      );
    },

    async postSessionGitPush(
      accountId,
      sessionId,
      idempotencyKey,
      body,
      query,
    ) {
      return postSessionGitMutation(
        accountId,
        sessionId,
        'push',
        idempotencyKey,
        {
          repoId: body.repoId,
          expectedHeadSha: body.expectedHeadSha,
          expectedBranch: body.expectedBranch,
          allowActiveTurn: body.allowActiveTurn,
        },
        query,
      );
    },

    async postSessionGitPull(
      accountId,
      sessionId,
      idempotencyKey,
      body,
      query,
    ) {
      return postSessionGitMutation(
        accountId,
        sessionId,
        'pull',
        idempotencyKey,
        {
          repoId: body.repoId,
          expectedHeadSha: body.expectedHeadSha,
          expectedBranch: body.expectedBranch,
          allowActiveTurn: body.allowActiveTurn,
        },
        query,
      );
    },

    async getSessionGitOperation(accountId, sessionId, operationId, query) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(
          sessionGitPath(
            accountId,
            sessionId,
            `operations/${encodeURIComponent(operationId)}`,
          ),
          { key: query.key, repoId: query.repoId },
        ),
        { jsonContractLabel: 'session git operation' },
      );
      return orThrow(parseCoreGitOperation(body), 'session git operation');
    },

    async postMessage(accountId, sessionId, input, options) {
      const body: Record<string, unknown> = { content: input.text };
      if (input.clientRequestId !== undefined) {
        body.clientRequestId = input.clientRequestId;
      }
      applyCoreTurnConfig(body, {
        modelDefinitionId: input.modelDefinitionId,
        // The one place the name changes: the DTO calls the per-message
        // override `thinkingLevel`, the Core body calls it `thinkingEffort`.
        thinkingEffort: input.thinkingLevel,
        fastMode: input.fastMode,
        capabilityBundle: input.capabilityBundle,
        additionalContext: input.additionalContext,
      });
      if (input.sender !== undefined) body.sender = input.sender;
      const rawResult = await postSessionMessage(
        accountId,
        sessionId,
        body,
        options,
      );
      const parsedResult = postMessageResultSchema.safeParse(rawResult);
      if (!parsedResult.success) {
        throw new CoreApiError(
          502,
          `agentic-core returned an unreadable posted message result: ${z.prettifyError(parsedResult.error)}`,
          CORE_CONTRACT_VIOLATION,
        );
      }
      const result = parsedResult.data;
      const message = orThrow(
        parseCoreMessage(result.message),
        'posted message',
      );
      if (
        input.clientRequestId !== undefined &&
        message.clientRequestId !== input.clientRequestId
      ) {
        throw new CoreApiError(
          502,
          'agentic-core returned a posted message with the wrong clientRequestId',
          CORE_CONTRACT_VIOLATION,
        );
      }
      return {
        message,
        replayed: result.replayed,
        resumed: result.resumed,
        streamAfter: result.streamAfter,
      };
    },

    async listMessages(accountId, sessionId, opts) {
      const params = new URLSearchParams();
      if (opts?.limit) params.set('limit', String(opts.limit));
      if (opts?.direction) params.set('direction', opts.direction);
      if (opts?.after !== undefined) params.set('after', String(opts.after));
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const result = await coreFetch<
        readonly unknown[] | { items: readonly unknown[] }
      >(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/messages${query}`,
        opts?.signal === undefined ? undefined : { signal: opts.signal },
      );
      const items = 'items' in result ? result.items : result;
      // A message that cannot be read fails the whole call rather than being
      // skipped: this list is what the billing sweep walks, and a dropped
      // message is spend nobody ever bills or hears about again.
      return items.map((item) =>
        orThrow(parseCoreMessage(item), 'transcript message'),
      );
    },

    async listSessionEvents(accountId, sessionId, opts) {
      const params = new URLSearchParams();
      if (opts?.after !== undefined) params.set('after', opts.after);
      if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
      const query = params.size > 0 ? `?${params.toString()}` : '';
      const result = await coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/events${query}`,
        { headers: conversationCapabilityHeaders(opts?.agentTasks) },
      );
      // Opposite call from `listMessages`: a tool event is display evidence,
      // so one unreadable row is skipped inside the parser rather than blanking
      // a whole transcript's tools. A malformed PAGE still throws.
      return orThrow(parseCoreSessionEvents(result), 'session events');
    },

    async listAgentTaskSummaries(accountId, query) {
      const params = new URLSearchParams();
      appendAll(params, 'agentSessionId', query.agentSessionIds);
      if (query.kind !== undefined) params.set('kind', query.kind);
      if (query.cursor !== undefined) params.set('cursor', query.cursor);
      if (query.limit !== undefined) params.set('limit', String(query.limit));
      return coreFetch<unknown>(
        'GET',
        `/context-accounts/${encodeURIComponent(accountId)}/agent-task-summaries${queryString(params)}`,
        {
          headers: conversationCapabilityHeaders(true),
          retryReadOnly: true,
          jsonContractLabel: 'agent task summaries',
        },
      );
    },

    async listAgentSessionTasks(accountId, sessionId, query) {
      const params = new URLSearchParams();
      if (query.kind !== undefined) params.set('kind', query.kind);
      if (query.status !== undefined) params.set('status', query.status);
      appendAll(params, 'taskId', query.taskIds);
      if (query.cursor !== undefined) params.set('cursor', query.cursor);
      if (query.limit !== undefined) params.set('limit', String(query.limit));
      return coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/tasks${queryString(params)}`,
        {
          headers: conversationCapabilityHeaders(true),
          retryReadOnly: true,
          jsonContractLabel: 'agent task list',
        },
      );
    },

    async getAgentTaskTranscriptBackward(accountId, sessionId, taskId, query) {
      const params = new URLSearchParams({ direction: 'backward' });
      if (query.messageBefore !== undefined)
        params.set('messageBefore', query.messageBefore);
      if (query.eventBefore !== undefined)
        params.set('eventBefore', query.eventBefore);
      params.set('limit', String(query.limit));
      return coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/transcript${queryString(params)}`,
        {
          headers: conversationCapabilityHeaders(true),
          retryReadOnly: true,
          jsonContractLabel: 'agent task transcript',
        },
      );
    },

    async getTerminalTranscriptTail(accountId, sessionId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/transcript?limit=1`,
        { signal: options?.signal },
      );
      return orThrow(
        parseCoreTerminalTranscriptTail(body),
        'terminal transcript tail',
      );
    },

    async streamEvents(accountId, sessionId, opts) {
      const query = opts.after
        ? `?after=${encodeURIComponent(opts.after)}`
        : '';
      const headers: Record<string, string> = {
        ...baseHeaders(),
        ...conversationCapabilityHeaders(opts.agentTasks),
        accept: 'text/event-stream',
      };
      // Forwarded as a HEADER so Core applies its own documented precedence
      // (Last-Event-ID wins over `?after=`) and parses composite stream ids.
      if (opts.lastEventId) headers['last-event-id'] = opts.lastEventId;
      const response = await fetch(
        `${baseUrl}${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/events/stream${query}`,
        {
          method: 'GET',
          headers,
          signal: opts.signal,
        },
      );
      if (!response.ok) throw await toApiError(response);
      return response;
    },

    async listModelDefinitions(opts) {
      const load = async (
        signal?: AbortSignal,
      ): Promise<readonly CoreModelDefinition[]> => {
        const result = await coreFetch<unknown>(
          'GET',
          '/global/agent-model-definitions',
          signal === undefined ? undefined : { signal },
        );
        return orThrow(parseCoreModelDefinitions(result), 'model definitions');
      };
      // A cancellation-scoped caller owns the lifetime of its Core request
      // (the `core-model-definition-snapshot` rule): it must neither cancel a
      // shared read nor adopt one that cannot honor its signal, so it bypasses
      // the cache entirely.
      if (opts?.signal !== undefined) return load(opts.signal);
      return throughGlobalDefinitionCache(
        () => modelDefinitionsCache,
        (slot) => {
          modelDefinitionsCache = slot;
        },
        () => load(),
      );
    },

    async listAccountModelDefinitions(accountId) {
      const result = await coreFetch<unknown>(
        'GET',
        `${accountPath(accountId)}/agent-model-definitions`,
      );
      return orThrow(parseCoreModelDefinitions(result), 'model definitions');
    },

    async updateAccountModelDefinition(accountId, definitionId, input) {
      await coreFetch<unknown>(
        'PATCH',
        `${accountPath(accountId)}/agent-model-definitions/${encodeURIComponent(definitionId)}`,
        { body: input },
      );
    },

    async createAccountModelDefinition(accountId, input) {
      await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/agent-model-definitions`,
        { body: input },
      );
    },

    async adoptGithubAppInstallation(accountId, installationId, body, signal) {
      const raw = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/github-app/installations/${encodeURIComponent(installationId)}/adopt`,
        // Rebuilt rather than forwarded: only the owner id may reach Core.
        { body: { githubAccountId: body.githubAccountId }, signal },
      );
      const parsed = githubAppAdoptionSchema.safeParse(raw);
      if (!parsed.success)
        throw new CoreApiError(
          502,
          'agentic-core returned an unreadable GitHub App installation adoption',
          CORE_CONTRACT_VIOLATION,
        );
      return {
        projectSourceId: parsed.data.projectSourceId,
        created: parsed.data.created,
        repositoryCount: parsed.data.repositoryCount,
      };
    },

    async listProjectSourceGithubRepositories(accountId, sourceId, options) {
      const body = await coreFetch<unknown>(
        'GET',
        withQuery(
          `${accountPath(accountId)}/project-sources/${encodeURIComponent(sourceId)}/github/repositories`,
          { refresh: options?.refresh },
        ),
        {
          jsonContractLabel: 'GitHub project source repository list',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(
        parseCoreProjectSourceRepositories(body),
        'GitHub project source repository list',
      );
    },

    async createProjectFromRepository(
      accountId,
      sourceId,
      repositoryExternalId,
      input,
      options,
    ) {
      // The route key is Core's repository UUID. GitHub's numeric id is the
      // other identifier a caller holds, and Core would answer it with a
      // plausible-looking 409 GITHUB_REPOSITORY_NOT_ACCESSIBLE, so a caller bug
      // is refused here before it can be mistaken for a lost grant.
      if (!z.uuid().safeParse(repositoryExternalId).success) {
        throw new TypeError(
          'createProjectFromRepository needs the Core repository UUID, not a GitHub repository id',
        );
      }
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/project-sources/${encodeURIComponent(sourceId)}/github/repositories/${encodeURIComponent(repositoryExternalId)}/projects`,
        {
          // Rebuilt rather than forwarded: Core stamps the identity into
          // nonSensitiveConfig itself, and a caller-supplied config is not sent.
          body: { name: input.name },
          jsonContractLabel: 'project',
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      return orThrow(parseCoreProject(body), 'project');
    },

    async getAgentDefinition(agentDefinitionId: string, opts) {
      const load = (signal?: AbortSignal): Promise<CoreAgentDefinition> =>
        coreFetch<CoreAgentDefinition>(
          'GET',
          `/global/agent-definitions/${encodeURIComponent(agentDefinitionId)}`,
          signal === undefined ? undefined : { signal },
        );
      // Same rule as `listModelDefinitions`: a caller-owned signal opts out.
      if (opts?.signal !== undefined) return load(opts.signal);
      return throughGlobalDefinitionCache(
        () => agentDefinitionCache.get(agentDefinitionId),
        (slot) => {
          if (slot === undefined)
            agentDefinitionCache.delete(agentDefinitionId);
          else agentDefinitionCache.set(agentDefinitionId, slot);
        },
        () => load(),
      );
    },
  };
}

let singleton: CoreFacade | null = null;

/** Module singleton reading env config on first use. */
export function getCoreFacade(): CoreFacade {
  singleton ??= createCoreFacade();
  return singleton;
}

function workspaceFilesPath(accountId: string, workspaceId: string): string {
  return `/context-accounts/${encodeURIComponent(accountId)}/workspaces/${encodeURIComponent(workspaceId)}/files`;
}
