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

export const AGENT_CONVERSATION_SECRET_REQUESTS_CAPABILITY = 'secret_requests';
const SECRET_REQUESTS_ANNOUNCED: Readonly<Record<string, string>> = {
  [AGENT_CONVERSATION_CAPABILITIES_HEADER]:
    AGENT_CONVERSATION_SECRET_REQUESTS_CAPABILITY,
};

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

export const CLOUD_SANDBOX_KEY = 'cloud';

export const CORE_CONTRACT_VIOLATION = 'CORE_CONTRACT_VIOLATION';

export const CLOUD_SANDBOX_TIMEOUT_MS = 2_400_000;

export const CLOUD_SANDBOX_SNAPSHOT_RETENTION = {
  count: 1,
  expiration: 2_592_000_000,
  deleteEvicted: true,
} as const;

export const CORE_SANDBOX_PROVISION_TIMEOUT_MS = 15_000;

const CORE_CAPABILITY_BLOB_REQUEST_TIMEOUT_MS = 15_000;
export const CORE_ATTACHMENT_UPLOAD_TIMEOUT_MS = 60_000;

export const CORE_FETCH_DEFAULT_TIMEOUT_MS = 60_000;

export const CORE_GLOBAL_DEFINITION_CACHE_TTL_MS = 60_000;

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
    expiresAtMs: Number.POSITIVE_INFINITY,
  };
  write(slot);
  const evictFailure = (): void => {
    if (read() === slot) write(undefined);
  };
  void promise.then(() => {
    slot.expiresAtMs = Date.now() + CORE_GLOBAL_DEFINITION_CACHE_TTL_MS;
  }, evictFailure);
  return promise;
}

interface CoreRequestOptions {
  readonly signal?: AbortSignal;
}

export interface CoreMessagePostOptions extends CoreRequestOptions {
  readonly secretRequests?: boolean;
}

export const CORE_CONTEXT_ITEM_PLACEMENT_CAPABILITY = 'context-item-placement';
export const CORE_MESSAGE_SENDER_CAPABILITY = 'message-sender';

const CORE_CAPABILITIES_TIMEOUT_MS = 5_000;

const capabilitiesResponseSchema = z.object({
  capabilities: z.array(z.string()),
});

interface MessageFieldVariant {
  readonly placement: boolean;
  readonly sender: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

function messageFieldVariants(
  body: Readonly<Record<string, unknown>>,
): readonly MessageFieldVariant[] {
  const placements = asksForPlacement(body) ? [true, false] : [true];
  const senders = body.sender !== undefined ? [true, false] : [true];
  return placements.flatMap((placement) =>
    senders.map((sender) => ({ placement, sender })),
  );
}

function rejectsNewerMessageField(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 400 &&
    /\b(placement|sender)\b/.test(error.message)
  );
}

export function isMessageRequestConflict(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'IDEMPOTENCY_KEY_CONFLICT'
  );
}

export type CoreSandboxLaunchMode = 'DEFERRED' | 'IMMEDIATE';

export interface SandboxTemplateInput {
  readonly name: string;
  readonly contextAccountBillingProfileId: string;
  readonly envPlaintext?: Readonly<Record<string, string>>;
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

export interface SandboxTemplateCommandInput {
  readonly command: string;
  readonly timeoutMs: number;
  readonly continueOnError: boolean;
  readonly cwd?: string;
}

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

interface CoreTurnConfig {
  readonly modelDefinitionId?: string;
  readonly thinkingEffort?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly capabilityBundle?: SessionCapabilityBundle;
  readonly additionalContext?: readonly CoreAdditionalContextItem[];
}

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

export interface CoreAgentTaskSummariesQuery {
  readonly agentSessionIds: readonly string[];
  readonly kind?: 'subagent' | 'background_shell';
  readonly cursor?: string;
  readonly limit?: number;
}

export interface CoreAgentTaskListQuery {
  readonly kind?: 'subagent' | 'background_shell';
  readonly status?: 'live' | 'all';
  readonly taskIds?: readonly string[];
  readonly cursor?: string;
  readonly limit?: number;
}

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
  createRunSandbox(
    accountId: string,
    request: CoreRunSandboxCreateRequest,
    options?: CoreRequestOptions,
  ): Promise<CoreRunSandbox>;
  openRunGitHubCredentials(
    accountId: string,
    sandboxId: string,
    request: CoreRunGitHubCredentialsOpenRequest,
    options?: CoreRequestOptions,
  ): Promise<CoreRunGitHubCredentials>;
  closeRunGitHubCredentials(
    accountId: string,
    sandboxId: string,
    incarnationId: string,
    options?: CoreRequestOptions,
  ): Promise<void>;
  deleteRunSandbox(
    accountId: string,
    sandboxId: string,
    options?: CoreRequestOptions,
  ): Promise<void>;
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
  stopSandboxProcess(
    accountId: string,
    sandboxId: string,
    processId: string,
    options?: CoreRequestOptions,
  ): Promise<CoreSandboxProcess>;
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
  listSessionAttachments(
    accountId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly CoreAttachmentRef[]>;
  listSessionAttachmentRows(
    accountId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<readonly CoreSessionAttachment[]>;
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
  listBillingProfiles(
    accountId: string,
  ): Promise<readonly CloudCoreBillingProfile[]>;
  listSandboxTemplates(
    accountId: string,
    options?: CoreRequestOptions,
  ): Promise<readonly CloudCoreSandboxTemplate[]>;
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
  getSandboxTemplate(
    accountId: string,
    templateId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxTemplateDetail>;
  createSandboxTemplateProject(
    accountId: string,
    templateId: string,
    input: SandboxTemplateProjectInput,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxTemplateMount>;
  replaceSandboxTemplateProjectSetupCommands(
    accountId: string,
    templateId: string,
    mountId: string,
    commands: readonly SandboxTemplateCommandInput[],
    options?: CoreRequestOptions,
  ): Promise<readonly CloudCoreSandboxTemplateCommand[]>;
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
  createSandbox(
    accountId: string,
    input: {
      name: string;
      sandboxTemplateId: string;
      launchMode?: CoreSandboxLaunchMode;
      workspaceRuntime?: 'SHARED_AGENT';
      ports?: readonly number[];
      projectCheckoutOverrides?: readonly CoreProjectCheckoutOverride[];
      envPlaintext?: Readonly<Record<string, string>>;
    },
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandbox>;
  listSandboxes(accountId: string): Promise<readonly CloudCoreSandbox[]>;
  updateSandboxPorts(
    accountId: string,
    sandboxId: string,
    ports: readonly number[] | null,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandbox>;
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
  stopSandbox(
    accountId: string,
    sandboxId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSandboxStopRequested>;
  teardownSandbox(
    accountId: string,
    sandboxId: string,
    idempotencyKey: string,
    options?: CoreRequestOptions & { readonly archiveFenceId?: string },
  ): Promise<CloudCoreSandboxTeardown>;
  acquireSandboxArchiveFence(
    accountId: string,
    sandboxId: string,
    fenceId: string,
  ): Promise<CloudCoreSandboxArchiveFence>;
  getSandboxArchiveFence(
    accountId: string,
    sandboxId: string,
    fenceId: string,
  ): Promise<CloudCoreSandboxArchiveFence>;
  releaseSandboxArchiveFence(
    accountId: string,
    sandboxId: string,
    fenceId: string,
  ): Promise<void>;
  claimSandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    claim: CoreSandboxMembershipClaim,
  ): Promise<CloudCoreSandboxMembershipOperation>;
  getSandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    operationId: string,
  ): Promise<CloudCoreSandboxMembershipOperation>;
  finalizeSandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    operationId: string,
    commitSecret: string,
  ): Promise<CloudCoreSandboxMembershipOperation>;
  cancelSandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    operationId: string,
    input: { readonly cancelSecret: string; readonly thenDelete?: boolean },
  ): Promise<CloudCoreSandboxMembershipOperation>;
  retrySandboxMembershipOperation(
    accountId: string,
    sandboxId: string,
    operationId: string,
  ): Promise<CloudCoreSandboxMembershipOperation>;
  getSandboxCommand(
    accountId: string,
    sandboxId: string,
    commandId: string,
  ): Promise<CloudCoreSandboxCommand>;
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
      readonly offset?: number;
      readonly signal?: AbortSignal;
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
  mkdirSessionPath(
    accountId: string,
    sessionId: string,
    input: { path: string; recursive?: boolean },
    options?: { key?: string; wake?: boolean },
  ): Promise<CloudSessionPathMutationResult>;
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
  attachSessionTerminal(
    accountId: string,
    sessionId: string,
    terminalId: string,
    options?: { key?: string; wake?: boolean },
  ): Promise<CoreSessionTerminalAttach>;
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
  cancelAgentSession(
    accountId: string,
    sessionId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreSessionCancellation>;
  interruptAgentSessionTurn(
    accountId: string,
    sessionId: string,
    turnId: string,
    reason?: CoreTurnInterruptReason,
  ): Promise<AgentTurnInterruptResult>;
  getAgentTaskControls(
    accountId: string,
    sessionId: string,
  ): Promise<CoreAgentTaskControls>;
  extendBackgroundWork(
    accountId: string,
    sessionId: string,
  ): Promise<CloudBackgroundWork>;
  stopAgentTask(
    accountId: string,
    sessionId: string,
    taskId: string,
  ): Promise<CoreAgentTaskStopReceipt>;
  stopAllAgentTasks(
    accountId: string,
    sessionId: string,
  ): Promise<CoreAgentTaskStopAllReceipt>;
  createAgentDelegation(
    accountId: string,
    parentSessionId: string,
    input: CoreDelegationCreateRequest & { readonly clientKey: string },
  ): Promise<CoreDelegationSnapshot>;
  lookupAgentDelegation(
    accountId: string,
    parentSessionId: string,
    clientKey: string,
  ): Promise<CoreDelegationLookup>;
  getAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
  ): Promise<CoreDelegationSnapshot>;
  activateAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
    clientKey: string,
  ): Promise<CoreDelegationSnapshot>;
  closeAgentDelegation(
    accountId: string,
    parentSessionId: string,
    clientKey: string,
  ): Promise<CoreDelegationClose>;
  listAgentDelegations(
    accountId: string,
    parentSessionId: string,
    query: CoreDelegationListQuery,
  ): Promise<CoreDelegationList>;
  messageAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
    kind: 'follow_up' | 'steer',
    input: CoreDelegationMessageRequest,
  ): Promise<CoreDelegationMessageReceipt>;
  interruptAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
  ): Promise<CoreDelegationSnapshot>;
  stopAgentDelegation(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
    reason: 'parent' | 'user',
  ): Promise<CoreDelegationStop>;
  readAgentDelegationResult(
    accountId: string,
    parentSessionId: string,
    delegationId: string,
    query: CoreDelegationResultQuery,
  ): Promise<CoreDelegationResultPage>;
  requestAgentDelegationSteering(
    accountId: string,
    childSessionId: string,
    input: { readonly clientRequestId: string; readonly message: string },
  ): Promise<CoreDelegationSteeringReceipt>;
  resumeAgentSessionWakes(accountId: string, sessionId: string): Promise<void>;
  listAgentSessionInteractions(
    accountId: string,
    sessionId: string,
    status?: CoreAgentSessionInteraction['status'],
  ): Promise<CoreAgentSessionInteraction[]>;
  respondToAgentSessionInteraction(
    accountId: string,
    sessionId: string,
    interactionId: string,
    payload: Record<string, unknown>,
  ): Promise<void>;
  submitAgentSessionSecrets(
    accountId: string,
    sessionId: string,
    interactionId: string,
    submission: CoreSecretSubmission,
  ): Promise<CoreSecretSubmitResult>;
  listAgentSessionSecrets(
    accountId: string,
    sessionId: string,
  ): Promise<CoreSessionSecret[]>;
  revokeAgentSessionSecret(
    accountId: string,
    sessionId: string,
    name: string,
  ): Promise<void>;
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
  postSessionGitCheckpoint(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitCheckpointRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  postSessionGitRestoreCheckpoint(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitRestoreCheckpointRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  postSessionGitBranchRename(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitBranchRenameRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  postSessionGitFetch(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitFetchRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  postSessionGitCommit(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitCommitRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  postSessionGitPush(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitPinnedHeadRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
  postSessionGitPull(
    accountId: string,
    sessionId: string,
    idempotencyKey: string,
    body: CoreGitPinnedHeadRequest,
    query: CoreGitMutationQuery,
  ): Promise<CoreGitOperation>;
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
      after?: number;
      signal?: AbortSignal;
    },
  ): Promise<readonly CloudCoreMessage[]>;
  listSessionEvents(
    accountId: string,
    sessionId: string,
    opts?: { after?: string; limit?: number; agentTasks?: boolean },
  ): Promise<CloudCoreSessionEventPage>;
  listAgentTaskSummaries(
    accountId: string,
    query: CoreAgentTaskSummariesQuery,
  ): Promise<unknown>;
  listAgentSessionTasks(
    accountId: string,
    sessionId: string,
    query: CoreAgentTaskListQuery,
  ): Promise<unknown>;
  getAgentTaskTranscriptBackward(
    accountId: string,
    sessionId: string,
    taskId: string,
    query: CoreAgentTaskTranscriptBackwardQuery,
  ): Promise<unknown>;
  getTerminalTranscriptTail(
    accountId: string,
    sessionId: string,
    options?: CoreRequestOptions,
  ): Promise<CloudCoreTerminalTranscriptTail>;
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
  listAccountModelDefinitions(
    accountId: string,
  ): Promise<readonly CoreModelDefinition[]>;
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
  listProjectSourceGithubRepositories(
    accountId: string,
    sourceId: string,
    options?: CoreRequestOptions & { readonly refresh?: boolean },
  ): Promise<readonly CloudCoreProjectSourceRepository[]>;
  createProjectFromRepository(
    accountId: string,
    sourceId: string,
    repositoryExternalId: string,
    input: { readonly name: string },
    options?: CoreRequestOptions,
  ): Promise<CloudCoreProject>;
}

export function coreSessionAttachmentContentSource(
  baseUrl: string,
  accountId: string,
  sessionId: string,
  attachmentId: string,
): string {
  return `${baseUrl}${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/content`;
}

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
      if (!code && /^[A-Z0-9_]+$/.test(detail)) code = detail;
    } else if (Array.isArray(detail)) {
      message = `${message}: ${detail.join('; ')}`;
    }
  } catch {}
  return new CoreApiError(response.status, message, code, body);
}

function accountPath(accountId: string): string {
  return `/context-accounts/${encodeURIComponent(accountId)}`;
}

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

function sessionDelegationsPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/delegations`;
}

function sessionTerminalPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/terminal`;
}

function sessionTerminalsPath(accountId: string, sessionId: string): string {
  return `${sessionsPath(accountId)}/${encodeURIComponent(sessionId)}/terminals`;
}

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
  const sendsKongAuthorization = !isAgenticCoreDirectOrigin(
    new URL(baseUrl).origin,
  );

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
      try {
        const parsed: T = await response.json();
        return parsed;
      } catch (error) {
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
            ...(input.ports === undefined ? {} : { ports: [...input.ports] }),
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
      const body: Record<string, unknown> = {
        agentDefinitionId: input.agentDefinitionId,
        contextAccountBillingProfileId: input.contextAccountBillingProfileId,
        mode: 'INTERACTIVE',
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
      if (!z.uuid().safeParse(repositoryExternalId).success) {
        throw new TypeError(
          'createProjectFromRepository needs the Core repository UUID, not a GitHub repository id',
        );
      }
      const body = await coreFetch<unknown>(
        'POST',
        `${accountPath(accountId)}/project-sources/${encodeURIComponent(sourceId)}/github/repositories/${encodeURIComponent(repositoryExternalId)}/projects`,
        {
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

export function getCoreFacade(): CoreFacade {
  singleton ??= createCoreFacade();
  return singleton;
}

function workspaceFilesPath(accountId: string, workspaceId: string): string {
  return `/context-accounts/${encodeURIComponent(accountId)}/workspaces/${encodeURIComponent(workspaceId)}/files`;
}
