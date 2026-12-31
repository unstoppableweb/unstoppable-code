import type {
  CoreWorkspaceFileRef,
  CoreWorkspaceFilesRepairResult,
  CoreWorkspaceFilePage,
} from '@/lib/agentic-core/types';

import { z } from 'zod';
import {
  redactToolCallInput,
  redactToolCallInputText,
} from '@canopy/agent-transcript/lib/tool-call-input-redaction';
import { isCanonicalGitHubId } from '@/lib/github/cloud-connection-contracts';
import {
  AGENT_TASK_HARNESSES,
  AGENT_TASK_KINDS,
  AGENT_TASK_OUTPUT_TAIL_MAX_CHARS,
  AGENT_TASK_PROMPT_MAX_CHARS,
  AGENT_TASK_STATUSES,
  AGENT_TASK_STOP_REASONS,
  AGENT_TASK_SUMMARY_MAX_CHARS,
  agentTaskSourceKey,
  parseAgentTaskRow,
  readAgentTaskNativeIds,
  type AgentTaskRow,
  type CloudSessionTerminalCredential,
  type CloudSessionTerminalKeepaliveResult,
  type CloudSessionFileContent,
  type CloudSessionFileListing,
  type CloudSessionFileIndex,
  type CloudSessionFileWriteResult,
  type CloudSessionPathMutationResult,
} from '@canopy/protocol/cloud-session';
import {
  readRemoteControlChatMessageAttachments,
  type ChatWatcherFiredInfo,
  type RemoteControlChatMessageAttachment,
} from '@canopy/protocol/remote-control/shell';
import { cloudWatcherFiredFromContext } from '@/lib/cloud/cloud-hidden-context';
import {
  maskCoreAgentTaskRow,
  maskCoreTaskUserMessage,
} from '@/lib/cloud/core-row-masking';
import { agentSentFromCoreSender } from '@/lib/cloud/cloud-agent-sender';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type {
  CodexAgentReceiver,
  CodexAgentState,
} from '@canopy/agent-transcript/types';

export type CloudCoreCost =
  | { readonly kind: 'billable'; readonly costUsd: string }
  | { readonly kind: 'zero' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'invalid'; readonly raw: unknown };

export type CloudCoreAssistantContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'reasoning'; readonly text: string }
  | {
      readonly type: 'tool_call';
      readonly toolCallId: string;
      readonly toolName: string;
    };

export interface CloudCoreMessage {
  readonly turnId?: string;
  readonly taskId?: string;
  readonly id: string;
  readonly clientRequestId?: string;
  readonly sequence?: number;
  readonly role: 'USER' | 'ASSISTANT' | 'SYSTEM' | 'TOOL';
  readonly text: string;
  readonly contentBlocks?: readonly CloudCoreAssistantContentBlock[];
  readonly cost: CloudCoreCost;
  readonly model?: CloudCoreModelRef;
  readonly usage?: CloudCoreUsage;
  readonly costBilledViaLlmProxy: boolean;
  readonly createdAtMs: number;
  readonly artifacts: readonly CloudCoreArtifact[];
  readonly attachments?: readonly RemoteControlChatMessageAttachment[];
  readonly watcherFired?: ChatWatcherFiredInfo;
  readonly agentSent?: AgentSentInfo;
  readonly sourceKey?: string;
  readonly reasoningText?: string;
}

export interface CloudCoreToolCall {
  readonly agentTask?: CloudAgentTask;
  readonly agentTasks?: readonly CloudAgentTask[];
  readonly taskId?: string;
  readonly agentSpawn?: CloudAgentSpawn;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly input: string;
  readonly sourceKey?: string;
  readonly codexCollab?: CloudCodexCollab;
}

export const CLOUD_CODEX_COLLAB_TOOLS = [
  'spawnAgent',
  'wait',
  'sendInput',
  'resumeAgent',
  'closeAgent',
] as const;
export type CloudCodexCollabTool = (typeof CLOUD_CODEX_COLLAB_TOOLS)[number];

export interface CloudCodexCollab {
  readonly tool?: CloudCodexCollabTool;
  readonly senderThreadId?: string;
  readonly receiverThreadIds: readonly string[];
  readonly receiverTaskIds: readonly string[];
  readonly prompt?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly status?: string;
  readonly agentsStates: Readonly<Record<string, CodexAgentState>>;
  readonly receiverAgents?: Readonly<Record<string, CodexAgentReceiver>>;
}

export type CloudCoreToolActivity =
  | { readonly kind: 'call'; readonly call: CloudCoreToolCall }
  | { readonly kind: 'result'; readonly result: CloudCoreToolResult };

export interface CloudCoreToolResult {
  readonly taskId?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly output: string;
  readonly isError: boolean;
  readonly sourceKey?: string;
  readonly codexCollab?: CloudCodexCollab;
}

export interface CloudCoreSessionEvent {
  readonly taskId?: string;
  readonly seq: string;
  readonly type: string;
  readonly payload: unknown;
  readonly occurredAtMs?: number;
}

export const CLOUD_WORKTREE_SESSION_REBUILT_NOTICE =
  "This worktree was rebuilt. The agent starts fresh from here and can't see the messages above.";

export const CLOUD_HISTORY_UNAVAILABLE_NOTICE =
  "Couldn't load session notices. Previous project files may be unavailable after continuation. Reload to try again.";

export const CLOUD_HISTORY_TRUNCATED_NOTICE =
  "Older messages in this chat aren't available.";

export const CLOUD_HISTORY_TOOLS_UNAVAILABLE_NOTICE =
  "Couldn't load tool details from before this worktree was rebuilt. Reload to try again.";

export interface CloudHarnessWarning {
  readonly warningCode: string;
  readonly warningMessage?: string;
  readonly warnings?: readonly string[];
  readonly filenames?: readonly string[];
  readonly sourceKey?: string;
}

export interface CloudCoreModelRef {
  readonly id: string;
  readonly label?: string;
  readonly contextWindow?: number;
}

export interface CloudCoreUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly contextTokens?: number;
  readonly contextWindow?: number;
}

export type CloudHarnessEvent =
  | {
      readonly kind: 'compaction';
      readonly trigger?: string;
      readonly summary?: string;
      readonly tokensBefore?: number;
      readonly tokensAfter?: number;
      readonly sourceKey?: string;
    }
  | {
      readonly kind: 'status';
      readonly status: 'compacting' | null;
      readonly sourceKey?: string;
    };

export interface CloudAgentTaskError {
  readonly taskId: string;
  readonly sourceKey?: string;
  readonly errorCode?: string;
  readonly message: string;
  readonly occurredAtMs?: number;
}

export interface CloudAgentSpawn {
  readonly subagentType: string | null;
  readonly description: string | null;
  readonly prompt: string | null;
  readonly runInBackground: boolean;
  readonly model: string | null;
}

export type CloudAgentTask = AgentTaskRow;

export interface CloudCoreTerminalTranscriptTail {
  readonly messages: readonly CloudCoreMessage[];
  readonly terminalStable: boolean;
  readonly messageWatermark: string;
}

export interface CloudCoreArtifact {
  readonly id?: string;
  readonly toolCallId: string;
  readonly artifactIndex: number;
  readonly kind: string;
  readonly label: string;
  readonly storageKind: 'inline' | 'blob';
  readonly sizeBytes?: number;
  readonly file: { readonly name: string; readonly content?: string };
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CloudCoreBillingProfile {
  readonly externalId: string;
  readonly name: string;
}

export interface CloudCoreSandboxTemplate {
  readonly externalId: string;
  readonly name: string;
}

export interface CloudCoreProjectSourceRepository {
  readonly externalId: string;
  readonly githubRepositoryId: string;
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly private: boolean;
  readonly defaultBranch: string | null;
  readonly accessStatus: string;
}

export interface CloudCoreProject {
  readonly externalId: string;
  readonly projectSourceId: string;
  readonly projectSourceType: string;
  readonly externalServiceSourceId: string;
  readonly name: string | null;
  readonly githubRepositoryId: string | null;
}

export interface CloudCoreSandboxTemplateCommand {
  readonly externalId: string;
  readonly sortOrder: number;
  readonly command: string;
  readonly cwd: string | null;
  readonly timeoutMs: number | null;
  readonly continueOnError: boolean;
}

export interface CloudCoreSandboxTemplateMount {
  readonly externalId: string;
  readonly projectId: string | null;
  readonly sortOrder: number;
  readonly subdirectoryName: string;
  readonly checkoutRef: string | null;
  readonly checkoutBranch: string | null;
  readonly checkoutDepth: number | null;
  readonly isEnabled: boolean;
}

export interface CloudCoreSandboxTemplateMountDetail extends CloudCoreSandboxTemplateMount {
  readonly setupCommands: readonly CloudCoreSandboxTemplateCommand[];
  readonly teardownCommands: readonly CloudCoreSandboxTemplateCommand[];
}

export interface CloudCoreSandboxTemplateFile {
  readonly externalId: string;
  readonly mountPath: string;
  readonly isEnabled: boolean;
}

export interface CloudCoreSandboxTemplateDetail {
  readonly externalId: string;
  readonly name: string;
  readonly billingProfileId: string | null;
  readonly isEnabled: boolean;
  readonly runtime: string | null;
  readonly persistent: boolean;
  readonly envPlaintext: Readonly<Record<string, unknown>> | null;
  readonly projects: readonly CloudCoreSandboxTemplateMountDetail[];
  readonly files: readonly CloudCoreSandboxTemplateFile[];
}

export interface CloudCoreSandbox {
  readonly externalId: string;
  readonly name: string;
  readonly status: string;
}

export interface CloudCoreSandboxRoute {
  readonly port: number;
  readonly url: string;
}

export interface CloudCoreSandboxDetail {
  readonly externalId: string;
  readonly status: string;
  readonly declaredPorts?: readonly number[];
  readonly routes: readonly CloudCoreSandboxRoute[];
  readonly expiresAt: string | null;
  readonly workspaceRuntime?: 'SHARED_AGENT';
  readonly workspaceMigratedTo?: string;
  readonly workspaceMigration?: WorkspaceMigrationProof;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly providerSessionId: string | null;
  readonly projectMounts: readonly CloudCoreSandboxProjectMount[];
  readonly vcpus?: number;
  readonly memoryMb?: number;
}

export interface CloudCoreSetupCommandResult {
  readonly success: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly setupRetryKey?: string;
}

export interface CloudCoreSandboxProjectMount {
  readonly commandResults?: readonly CloudCoreSetupCommandResult[] | null;
  readonly setupRun?: CloudCoreProjectSetupRun | null;
  readonly setupLastRun?: CloudCoreProjectSetupRun | null;
  readonly setupPending?: { readonly command: string } | null;
  readonly externalId: string;
  readonly mountPath?: string;
  readonly status: string;
  readonly refreshPolicy: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export function mountForRepository(
  detail: Pick<CloudCoreSandboxDetail, 'projectMounts'>,
  subdirectoryName: string,
): CloudCoreSandboxProjectMount | null {
  return mountAtPath(detail, repositoryMountPath(subdirectoryName));
}

export function repositoryMountPath(subdirectoryName: string): string {
  return `/vercel/sandbox/${subdirectoryName}`;
}

export function mountAtPath(
  detail: Pick<CloudCoreSandboxDetail, 'projectMounts'>,
  mountPath: string,
): CloudCoreSandboxProjectMount | null {
  const matches = detail.projectMounts.filter(
    (mount) => mount.mountPath === mountPath,
  );
  const [only] = matches;
  return matches.length === 1 && only !== undefined ? only : null;
}

export interface CloudCoreProjectSetupRun {
  readonly id: string;
  readonly key: string;
  readonly providerSessionId: string;
  readonly status: CloudCoreSandboxCommandStatus;
  readonly command: string;
  readonly output: string;
  readonly exitCode: number | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly timedOut: boolean;
  readonly canCancel: boolean;
  readonly cancelRequested: boolean;
  readonly terminationConfirmed: boolean;
  readonly startError?: {
    readonly code: string;
    readonly message: string;
  };
}

export type CloudCoreSandboxCommandStatus =
  | 'QUEUED'
  | 'STARTING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT';

export interface CloudCoreSandboxCommand {
  readonly id: string;
  readonly status: CloudCoreSandboxCommandStatus;
  readonly exitCode: number | null;
}

export type CloudCoreSandboxTeardown =
  | { readonly status: 'SKIPPED' }
  | {
      readonly status: 'STARTED';
      readonly command: { readonly id: string; readonly status: string };
    };

export interface CloudCoreSandboxStopRequested {
  readonly requested: true;
}

export interface CloudCoreSandboxArchiveFence {
  readonly fenceId: string;
  readonly state: 'DRAINING' | 'HELD';
  readonly sandboxStatus: string;
  readonly providerSessionId: string | null;
  readonly drainedProviderSessionId: string | null;
  readonly retryAfterMs: number | null;
}

export const CORE_SANDBOX_MEMBERSHIP_STATES = [
  'DRAINING',
  'MATERIALIZING',
  'VERIFIED',
  'MATERIALIZATION_FAILED',
  'CANCELLING',
  'FINALIZED',
  'CANCELLED',
  'ABANDONED',
] as const;
export type CloudCoreSandboxMembershipState =
  (typeof CORE_SANDBOX_MEMBERSHIP_STATES)[number];

export interface CloudCoreSandboxMembershipOperation {
  readonly id: string;
  readonly sandboxId: string;
  readonly state: CloudCoreSandboxMembershipState;
  readonly additions: readonly {
    readonly mountId: string;
    readonly projectId: string;
    readonly mountPath: string;
    readonly checkoutBranch: string;
    readonly headSha: string | null;
  }[];
  readonly retryAfterMs: number | null;
  readonly error: { readonly code: string } | null;
}

export type CloudCoreGitRepositoryStatus =
  | {
      readonly state: 'OK';
      readonly repoId: string;
      readonly branch: string | null;
      readonly headSha: string | null;
      readonly upstream: string | null;
      readonly ahead: number | null;
      readonly behind: number | null;
      readonly dirty: boolean;
    }
  | {
      readonly state: 'ERROR';
      readonly repoId: string;
      readonly error: { readonly code: string; readonly message: string };
    };

export interface CloudCoreGitStatus {
  readonly sandboxId: string;
  readonly generation: string;
  readonly sampledAt: string;
  readonly repositories: readonly CloudCoreGitRepositoryStatus[];
}

export type CloudCoreGitChangedFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'type_changed'
  | 'untracked';

export interface CloudCoreGitChangedFile {
  readonly filePath: string;
  readonly status: CloudCoreGitChangedFileStatus;
  readonly insertions: number | null;
  readonly deletions: number | null;
  readonly binary: boolean;
}

export interface CloudCoreGitChanges {
  readonly headSha: string;
  readonly truncated: boolean;
  readonly files: readonly CloudCoreGitChangedFile[];
}

export type CloudCoreGitScope = 'uncommitted' | 'committed' | 'combined';

export interface CloudCoreGitChangeSetFile extends CloudCoreGitChangedFile {
  readonly previousPath: string | null;
  readonly staged: boolean | null;
}

export interface CloudCoreGitChangeSet {
  readonly generation: string | null;
  readonly repoId: string | null;
  readonly scope: CloudCoreGitScope | null;
  readonly base: string | null;
  readonly headSha: string;
  readonly mergeBaseSha: string | null;
  readonly truncated: boolean;
  readonly files: readonly CloudCoreGitChangeSetFile[];
}

export interface CloudCoreGitDiff {
  readonly generation: string | null;
  readonly repoId: string | null;
  readonly scope: CloudCoreGitScope | null;
  readonly base: string | null;
  readonly headSha: string;
  readonly mergeBaseSha: string | null;
  readonly truncated: boolean;
  readonly path: string;
  readonly patch: string;
  readonly binary: boolean;
}

export type CloudCoreGitOperationType =
  | 'CHECKPOINT'
  | 'RESTORE_CHECKPOINT'
  | 'BRANCH_RENAME'
  | 'COMMIT'
  | 'PUSH'
  | 'PULL'
  | 'FETCH';

export type CloudCoreGitOperationStatus =
  | 'QUEUED'
  | 'STARTING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT';

interface CloudCoreGitCheckpointFields {
  readonly checkpointSha: string;
  readonly ref: string;
  readonly headSha: string;
  readonly branch: string | null;
}

export type CloudCoreGitOperationResult =
  | { readonly type: 'FETCH'; readonly headSha: string | null }
  | ({ readonly type: 'CHECKPOINT' } & CloudCoreGitCheckpointFields)
  | ({ readonly type: 'RESTORE_CHECKPOINT' } & CloudCoreGitCheckpointFields)
  | {
      readonly type: 'BRANCH_RENAME';
      readonly outcome: 'RENAMED' | 'UNCHANGED' | 'SKIPPED_PUBLISHED';
      readonly branch: string;
      readonly previousBranch: string | null;
      readonly upstreamUnset: boolean;
    }
  | {
      readonly type: 'COMMIT';
      readonly headSha: string;
      readonly parentSha: string;
      readonly branch: string;
    }
  | {
      readonly type: 'PUSH';
      readonly outcome: 'PUSHED' | 'ALREADY_PUSHED';
      readonly headSha: string;
      readonly branch: string;
      readonly remoteShaBefore: string | null;
      readonly upstreamSet: boolean;
      readonly reconciled: boolean;
    }
  | {
      readonly type: 'PULL';
      readonly outcome: 'FAST_FORWARDED' | 'UP_TO_DATE';
      readonly previousHeadSha: string;
      readonly headSha: string;
    };

const CORE_GIT_OPERATION_ERROR_DETAIL_KEYS = [
  'remote_sha',
  'actual_checkpoint',
  'actual_head',
  'actual_branch',
] as const;

export const CORE_GIT_PUSH_REJECTION_REASONS = [
  'workflow_permission',
  'non_fast_forward',
  'protected_branch',
  'hook_declined',
  'auth',
  'unknown',
] as const;
export type CoreGitPushRejectionReason =
  (typeof CORE_GIT_PUSH_REJECTION_REASONS)[number];

export type CloudCoreGitOperationErrorDetails = Readonly<
  Partial<
    Record<(typeof CORE_GIT_OPERATION_ERROR_DETAIL_KEYS)[number], string>
  > & { reason?: CoreGitPushRejectionReason }
>;

export interface CloudCoreGitOperationError {
  readonly code: string;
  readonly message: string;
  readonly details: CloudCoreGitOperationErrorDetails;
}

export interface CloudCoreGitOperation {
  readonly id: string;
  readonly type: CloudCoreGitOperationType;
  readonly sandboxId: string;
  readonly repoId: string;
  readonly status: CloudCoreGitOperationStatus;
  readonly result: CloudCoreGitOperationResult | null;
  readonly error: CloudCoreGitOperationError | null;
}

export const workspaceMigrationProofSchema = z.object({
  version: z.literal(1),
  operationId: z.string().uuid(),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  cloudAccountExternalId: z.string().uuid(),
  contextAccountExternalId: z.string().uuid(),
  workspaceExternalId: z.string().uuid(),
  oldWorkspaceSandboxId: z.string().uuid(),
  canonicalWorkspaceSandboxId: z.string().uuid(),
  coreMigrationComplete: z.literal(true),
});
export type WorkspaceMigrationProof = z.infer<
  typeof workspaceMigrationProofSchema
>;

export type CloudCoreSandboxUsageStatus =
  | 'NOT_STARTED'
  | 'ACCUMULATING'
  | 'FINALIZED'
  | 'UNAVAILABLE';

export interface CloudCoreSandboxUsage {
  readonly coreSandboxId: string;
  readonly status: string;
  readonly billingGenerationId: string | null;
  readonly usageStatus: CloudCoreSandboxUsageStatus;
  readonly activeCpuUsageMs: bigint | null;
  readonly runningDurationMs: bigint | null;
  readonly networkIngressBytes: bigint | null;
  readonly networkEgressBytes: bigint | null;
  readonly costUsd: string | null;
}

export interface CloudCoreSessionDetail {
  readonly id: string;
  readonly status: string;
  readonly protocolVersion?: 2;
  readonly activeTurnId?: string;
  readonly messageCount?: number;
  readonly workflowRunId?: string | null;
}

const CONVERSATION_TURN_SOURCE_KEY = /^conversation-turn:(.+):generation:\d+$/u;

export function conversationTurnIdOf(activeTurnId: string): string {
  return CONVERSATION_TURN_SOURCE_KEY.exec(activeTurnId)?.[1] ?? activeTurnId;
}

export interface CloudCoreAgentConversationReadiness {
  readonly '@type': 'agent_conversation_readiness';
  readonly protocolVersion: 2;
  readonly available: boolean;
  readonly reason?:
    | 'CORE_DISABLED'
    | 'CONFIG_INVALID'
    | 'SCOPE_NOT_AUTHORIZED'
    | 'RUNNER_UNAVAILABLE'
    | 'RUNNER_CAPABILITY_MISMATCH'
    | 'UNSUPPORTED_SESSION';
  readonly queueLimit: number;
  readonly replayPageLimit: number;
  readonly recoveryBufferLimit: number;
}

export interface CoreSessionAttachment {
  readonly id: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly size: number;
  readonly contentSha256: string;
  readonly storageKind: 'blob';
  readonly contentPath: string;
  readonly createdAt?: string;
}

export interface CloudCoreDeliverable {
  readonly deliverableId: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly contentSha256: string;
  readonly createdAt: string;
  readonly contentPath: string;
}

export interface CloudCoreSessionCancellation {
  readonly agentSessionId: string;
  readonly status: string;
}

export type CloudWireFrame =
  | {
      readonly type: 'message.start';
      readonly turnId?: string;
      readonly taskId?: string;
      readonly sourceKey?: string;
      readonly role: 'assistant' | 'other';
    }
  | {
      readonly type: 'message.delta';
      readonly taskId?: string;
      readonly sourceKey?: string;
      readonly textDelta: string;
    }
  | {
      readonly type: 'message.finish';
      readonly taskId?: string;
      readonly sourceKey?: string;
      readonly model?: CloudCoreModelRef;
      readonly usage?: CloudCoreUsage;
      readonly costUsd?: number;
      readonly finalText?: string;
      readonly reasoningText?: string;
      readonly finishReason?: string;
      readonly messageId?: string;
      readonly contentBlocks?: readonly CloudCoreAssistantContentBlock[];
    }
  | { readonly type: 'artifact.created'; readonly artifact: CloudCoreArtifact }
  | { readonly type: 'tool.call'; readonly call: CloudCoreToolCall }
  | { readonly type: 'tool.result'; readonly result: CloudCoreToolResult }
  | {
      readonly type: 'message.reasoning';
      readonly taskId?: string;
      readonly sourceKey?: string;
      readonly reasoningDelta: string;
    }
  | {
      readonly type: 'error';
      readonly errorCode?: string;
      readonly message?: string;
    }
  | ({ readonly type: 'harness.warning' } & CloudHarnessWarning)
  | ({ readonly type: 'harness.event' } & CloudHarnessEvent)
  | ({ readonly type: 'task.error' } & CloudAgentTaskError)
  | {
      readonly type: 'task.upsert';
      readonly task: CloudAgentTask;
      readonly sourceKey?: string;
    }
  | { readonly type: 'ignored'; readonly event: string }
  | {
      readonly type: 'unparseable';
      readonly event: string;
      readonly issue: string;
    };

export type CloudWireParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issue: string };

const UNKNOWN_TOOL_CALL_ID = 'unknown';

const FILE_NAME_KEYS = ['filePath', 'filename', 'fileName'] as const;

const CONTENT_KEYS = ['content', 'text', 'body', 'markdown'] as const;

const TITLE_KEYS = ['title', 'name'] as const;

const payloadSchema = z.record(z.string(), z.unknown());

const artifactSchema = z.object({
  id: z.string().optional().catch(undefined),
  toolCallId: z.string().catch(UNKNOWN_TOOL_CALL_ID),
  artifactIndex: z.number().catch(0),
  kind: z.string().catch('artifact'),
  label: z.string().optional().catch(undefined),
  storageKind: z.string().catch('inline'),
  sizeBytes: z.union([z.string(), z.number()]).optional().catch(undefined),
  payload: payloadSchema.optional().catch(undefined),
});

const coreModelRefSchema = z
  .union([
    z.string(),
    z.object({
      id: z.string(),
      name: z.string().nullish().catch(null),
      contextWindow: z.number().nullish().catch(null),
    }),
  ])
  .nullish()
  .catch(null);

function readModelRef(
  raw: z.infer<typeof coreModelRefSchema>,
): CloudCoreModelRef | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'string') return { id: raw };
  const contextWindow = readTokenCount(raw.contextWindow);
  return {
    id: raw.id,
    ...(raw.name ? { label: raw.name } : {}),
    ...(contextWindow !== undefined && contextWindow > 0
      ? { contextWindow }
      : {}),
  };
}

function readTokenCount(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

const tokenCountSchema = z.number().nullish().catch(null);

const usageSchema = z
  .object({
    inputTokens: tokenCountSchema,
    outputTokens: tokenCountSchema,
    totalTokens: tokenCountSchema,
    inputTokenDetails: z
      .object({
        noCacheTokens: tokenCountSchema,
        cacheReadTokens: tokenCountSchema,
        cacheWriteTokens: tokenCountSchema,
      })
      .nullish()
      .catch(null),
    outputTokenDetails: z
      .object({ reasoningTokens: tokenCountSchema })
      .nullish()
      .catch(null),
    contextTokens: tokenCountSchema,
    contextWindow: tokenCountSchema,
  })
  .nullish()
  .catch(null);

function readUsage(
  raw: z.infer<typeof usageSchema>,
): CloudCoreUsage | undefined {
  if (!raw) return undefined;
  const entries: Array<[keyof CloudCoreUsage, number | undefined]> = [
    ['inputTokens', readTokenCount(raw.inputTokens)],
    ['outputTokens', readTokenCount(raw.outputTokens)],
    ['totalTokens', readTokenCount(raw.totalTokens)],
    ['cacheReadTokens', readTokenCount(raw.inputTokenDetails?.cacheReadTokens)],
    [
      'cacheWriteTokens',
      readTokenCount(raw.inputTokenDetails?.cacheWriteTokens),
    ],
    [
      'reasoningTokens',
      readTokenCount(raw.outputTokenDetails?.reasoningTokens),
    ],
    ['contextTokens', readTokenCount(raw.contextTokens)],
    ['contextWindow', readTokenCount(raw.contextWindow)],
  ];
  const usage: { -readonly [K in keyof CloudCoreUsage]?: number } = {};
  let present = false;
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    if (key === 'contextWindow' && value === 0) continue;
    usage[key] = value;
    present = true;
  }
  return present ? usage : undefined;
}

export function readCoreMessageModel(
  raw: unknown,
): CloudCoreModelRef | undefined {
  return readModelRef(coreModelRefSchema.parse(raw));
}

export function readCoreMessageUsage(raw: unknown): CloudCoreUsage | undefined {
  return readUsage(usageSchema.parse(raw));
}

const finishCostSchema = z
  .object({
    available: z.boolean().nullish().catch(null),
    totalCostUsd: z.union([z.number(), z.string()]).nullish().catch(null),
  })
  .nullish()
  .catch(null);

function readFinishCost(
  raw: z.infer<typeof finishCostSchema>,
): number | undefined {
  if (!raw || raw.available !== true) return undefined;
  const value =
    typeof raw.totalCostUsd === 'string'
      ? raw.totalCostUsd.trim() === ''
        ? undefined
        : Number(raw.totalCostUsd)
      : raw.totalCostUsd;
  return readTokenCount(value);
}

const thinkingSchema = z
  .object({
    reasoningTextAvailable: z.boolean().nullish().catch(null),
    reasoningText: z.string().nullish().catch(null),
  })
  .nullish()
  .catch(null);

const assistantContentBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('reasoning'), text: z.string() }),
  z.object({
    type: z.literal('tool_call'),
    toolCallId: z.string(),
    toolName: z.string(),
  }),
]);

const assistantContentBlocksSchema = z
  .array(assistantContentBlockSchema)
  .optional()
  .catch(undefined);

function readReasoningText(
  thinking: z.infer<typeof thinkingSchema>,
): string | undefined {
  return thinking?.reasoningTextAvailable === true &&
    thinking.reasoningText &&
    thinking.reasoningText.length > 0
    ? thinking.reasoningText
    : undefined;
}

const messageSchema = z.object({
  id: z.string(),
  clientRequestId: z.string().min(1).optional().catch(undefined),
  seq: z.number().int().min(1).max(2_147_483_647).optional().catch(undefined),
  role: z.enum(['USER', 'ASSISTANT', 'SYSTEM', 'TOOL']).catch('SYSTEM'),
  content: z.unknown(),
  contentBlocks: assistantContentBlocksSchema,
  costUsd: z.unknown(),
  incurredCostUsd: z.unknown(),
  copiedHistoricalCostUsd: z.unknown(),
  model: coreModelRefSchema,
  usage: usageSchema,
  costBilledViaLlmProxy: z.boolean().catch(false),
  createdAt: z.string().nullish().catch(null),
  artifacts: z.array(z.unknown()).catch([]),
  attachments: z.unknown().optional().catch(undefined),
  additionalContext: z.unknown().optional().catch(undefined),
  sender: z.unknown().optional().catch(undefined),
  taskId: z.string().nullish().catch(null),
  sourceKey: z.string().nullish().catch(null),
  turnId: z.string().nullish().catch(null),
  thinking: thinkingSchema,
});

const terminalMessagePayloadSchema = z
  .unknown()
  .refine((message) => message !== null && message !== undefined, {
    message: 'message-bearing transcript item must contain a message',
  });

const terminalTranscriptItemSchema = z.discriminatedUnion('@type', [
  z.object({
    '@type': z.literal('agent_session_transcript_message'),
    message: terminalMessagePayloadSchema,
  }),
  z.object({
    '@type': z.literal('agent_session_transcript_assistant_turn'),
    message: terminalMessagePayloadSchema,
    sourceKey: z.string().min(1),
    toolEvents: z.array(z.unknown()),
    error: z.unknown().nullable(),
    evidenceComplete: z.boolean(),
  }),
  z.object({
    '@type': z.literal('agent_session_transcript_event_turn'),
    message: z.null(),
    sourceKey: z.string().min(1).nullable(),
    firstOccurredAt: z
      .string()
      .refine((value) => Number.isFinite(Date.parse(value))),
    firstEventSeq: z.string().regex(/^(0|[1-9][0-9]*)$/),
    toolEvents: z.array(z.unknown()),
    error: z.unknown().nullable(),
    evidenceComplete: z.boolean(),
  }),
]);

const terminalTranscriptTailSchema = z
  .object({
    '@type': z.literal('agent_session_transcript_page'),
    items: z.array(terminalTranscriptItemSchema),
    messageWatermark: z.string().regex(/^(0|[1-9][0-9]*)$/),
    eventWatermark: z.string().regex(/^(0|[1-9][0-9]*)$/),
    previousCursor: z.string().nullable(),
    nextCursor: z.null(),
    terminalStable: z.boolean(),
    evidenceComplete: z.boolean(),
    complete: z.boolean(),
    retryAfterMs: z.number().finite().nonnegative().nullable().optional(),
  })
  .superRefine((page, context) => {
    const messageItemCount = page.items.filter(
      (item) => item['@type'] !== 'agent_session_transcript_event_turn',
    ).length;
    if (messageItemCount > 1) {
      context.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'terminal page contained more than one message-bearing item',
      });
    }
    if (messageItemCount === 0 && page.messageWatermark !== '0') {
      context.addIssue({
        code: 'custom',
        path: ['messageWatermark'],
        message: 'message-free transcript must have a zero message watermark',
      });
    }
    if (messageItemCount > 0 && page.messageWatermark === '0') {
      context.addIssue({
        code: 'custom',
        path: ['messageWatermark'],
        message: 'message-bearing transcript must have a non-zero watermark',
      });
    }
  });

const textPartSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
});

const sessionDetailSchema = z.object({
  id: z.string(),
  status: z.string().catch(''),
  protocolVersion: z.literal(2).optional(),
  activeTurnId: z.string().min(1).nullish().catch(null),
  messages: z.array(z.unknown()).optional().catch(undefined),
  workflowRunId: z.string().min(1).nullable().optional().catch(undefined),
});

const agentConversationReadinessSchema = z.object({
  '@type': z.literal('agent_conversation_readiness'),
  protocolVersion: z.literal(2),
  available: z.boolean(),
  reason: z
    .enum([
      'CORE_DISABLED',
      'CONFIG_INVALID',
      'SCOPE_NOT_AUTHORIZED',
      'RUNNER_UNAVAILABLE',
      'RUNNER_CAPABILITY_MISMATCH',
      'UNSUPPORTED_SESSION',
    ])
    .optional(),
  queueLimit: z.number().int().nonnegative(),
  replayPageLimit: z.number().int().positive(),
  recoveryBufferLimit: z.number().int().positive(),
});

const sessionAttachmentSchema = z
  .object({
    id: z.uuid(),
    filename: z.string().min(1),
    mediaType: z.string().min(1),
    size: z.number().int().nonnegative(),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    storageKind: z.literal('blob'),
    contentPath: z.string().min(1),
    createdAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

const sessionDeliverableSchema = z
  .object({
    deliverableId: z.uuid(),
    filename: z.string().min(1),
    mediaType: z.string().min(1),
    sizeBytes: z.number().int().nonnegative().safe(),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
    contentPath: z.string().min(1),
  })
  .strict();

const sessionCancellationSchema = z.object({
  agentSessionId: z.string(),
  status: z.string().catch(''),
});

const capabilityBlobSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const missingCapabilityBlobsSchema = z.object({
  missing: z.array(capabilityBlobSha256Schema).max(4096),
});

const billingProfileListSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string().catch(''),
  }),
);

const sandboxTemplateSchema = z.object({
  id: z.string(),
  name: z.string().catch(''),
});

const sandboxTemplateListSchema = z.array(sandboxTemplateSchema);

const githubIdSchema = z.string().refine(isCanonicalGitHubId, {
  message: 'not a canonical GitHub id',
});

const CORE_REPOSITORY_ACCESS_STATUS_MAX_LENGTH = 64;

const projectSourceRepositorySchema = z.object({
  id: z.uuid(),
  githubRepositoryId: githubIdSchema,
  fullName: z.string().min(1),
  owner: z.string().min(1),
  name: z.string().min(1),
  private: z.boolean(),
  defaultBranch: z.string().nullable(),
  accessStatus: z.string().max(CORE_REPOSITORY_ACCESS_STATUS_MAX_LENGTH),
});

const projectSourceRepositoryListSchema = z.array(
  projectSourceRepositorySchema,
);

const coreProjectSchema = z.object({
  '@type': z.literal('context_account_project'),
  id: z.string().min(1),
  contextAccountProjectSource: z.object({
    id: z.string().min(1),
    type: z.string().min(1),
  }),
  externalServiceSourceId: z.string().min(1),
  name: z.string().nullable(),
  nonSensitiveConfig: z.unknown(),
});

const templateCommandSchema = z.object({
  id: z.string().min(1),
  sortOrder: z.number().int(),
  command: z.string(),
  cwd: z.string().nullish(),
  timeoutMs: z.number().int().nullish(),
  continueOnError: z.boolean(),
});

const templateCommandListSchema = z.array(templateCommandSchema);

const templateMountSchema = z.object({
  '@type': z.literal('context_account_sandbox_template_project'),
  id: z.string().min(1),
  contextAccountProjectId: z.string().min(1).nullish(),
  sortOrder: z.number().int(),
  subdirectoryName: z.string(),
  checkoutRef: z.string().nullish(),
  checkoutBranch: z.string().nullish(),
  checkoutDepth: z.number().int().nullish(),
  isEnabled: z.boolean(),
});

const templateMountDetailSchema = templateMountSchema.extend({
  setupCommands: templateCommandListSchema,
  teardownCommands: templateCommandListSchema,
});

const templateFileSchema = z.object({
  id: z.string().min(1),
  mountPath: z.string(),
  isEnabled: z.boolean(),
});

const sandboxTemplateDetailSchema = z.object({
  '@type': z.literal('context_account_sandbox_template'),
  id: z.string().min(1),
  name: z.string(),
  contextAccountBillingProfileId: z.string().min(1).nullish(),
  isEnabled: z.boolean(),
  runtime: z.string().nullish(),
  persistent: z.boolean(),
  envPlaintext: z.record(z.string(), z.unknown()).nullish(),
  projects: z.array(templateMountDetailSchema),
  files: z.array(templateFileSchema),
});

const sandboxSchema = z.object({
  id: z.string(),
  name: z.string().catch(''),
  status: z.string().catch(''),
});

const sandboxRouteSchema = z.object({
  port: z.number().int(),
  url: z.string().min(1),
});

const sandboxProjectSetupRunSchema = z.object({
  id: z.string().uuid(),
  key: z.string().uuid(),
  providerSessionId: z.string().min(1),
  status: z.enum([
    'QUEUED',
    'STARTING',
    'RUNNING',
    'SUCCEEDED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
  ]),
  command: z.string(),
  output: z.string(),
  exitCode: z.number().int().nullable(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  timedOut: z.boolean(),
  canCancel: z.boolean(),
  cancelRequested: z.boolean(),
  terminationConfirmed: z.boolean(),
  startError: z
    .object({
      code: z.string().min(1).max(100),
      message: z.string().min(1).max(2_000),
    })
    .optional(),
});
const sandboxProjectMountSchema = z.object({
  setupPending: z.object({ command: z.string() }).nullish(),
  setupRun: sandboxProjectSetupRunSchema.nullish(),
  setupLastRun: sandboxProjectSetupRunSchema
    .refine(
      (run) =>
        !['QUEUED', 'STARTING', 'RUNNING'].includes(run.status) &&
        run.terminationConfirmed &&
        !run.canCancel,
      {
        message:
          'Historical setup must be confirmed terminal and not cancellable',
      },
    )
    .nullish(),
  commandResults: z
    .array(
      z.object({
        success: z.boolean(),
        exitCode: z.number().int(),
        stdout: z.string(),
        stderr: z.string(),
        setupRetryKey: z.string().optional(),
      }),
    )
    .nullish(),
  externalId: z.string().min(1),
  mountPath: z.string().nullish(),
  status: z.string(),
  refreshPolicy: z.string().nullish(),
  errorCode: z.string().nullish(),
  errorMessage: z.string().nullish(),
});

const sandboxDetailSchema = z.object({
  id: z.string(),
  status: z.string().catch(''),
  declaredPorts: z.array(z.number().int()).optional(),
  routes: z.array(z.unknown()).nullish(),
  expiresAt: z.string().nullish(),
  workspaceRuntime: z.literal('SHARED_AGENT').optional(),
  workspaceMigratedTo: z.string().uuid().optional(),
  workspaceMigration: workspaceMigrationProofSchema.optional(),
  errorCode: z.string().nullish(),
  errorMessage: z.string().nullish(),
  providerSessionId: z.string().nullish(),
  projectMounts: z.array(sandboxProjectMountSchema).nullish(),
  vcpus: z.number().int().positive().nullish().catch(null),
  memoryMb: z.number().int().positive().nullish().catch(null),
});

const sandboxListSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string(),
    status: z.string(),
  }),
);

const sandboxStopRequestedSchema = z.object({
  '@type': z.literal('context_account_sandbox_stop_requested'),
  id: z.string().min(1),
});

const sandboxArchiveFenceSchema = z.object({
  fenceId: z.string().min(1),
  state: z.enum(['DRAINING', 'HELD']),
  sandboxStatus: z.string(),
  providerSessionId: z.string().min(1).nullable(),
  drainedProviderSessionId: z.string().min(1).nullable(),
  retryAfterMs: z.number().int().nonnegative().nullable(),
});

const sandboxMembershipOperationSchema = z.object({
  id: z.string().min(1),
  sandboxId: z.string().min(1),
  state: z.enum(CORE_SANDBOX_MEMBERSHIP_STATES),
  additions: z.array(
    z.object({
      mountId: z.string().min(1),
      projectId: z.string().min(1),
      mountPath: z.string().min(1),
      checkoutBranch: z.string().min(1),
      headSha: z.string().min(1).nullable(),
    }),
  ),
  retryAfterMs: z.number().int().nonnegative().nullable(),
  error: z.object({ code: z.string().min(1) }).nullable(),
});

const sandboxTeardownSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('SKIPPED') }),
  z.object({
    status: z.literal('STARTED'),
    command: z.object({ id: z.string().min(1), status: z.string() }),
  }),
]);

const sandboxCommandSchema = z.object({
  id: z.string().min(1),
  status: z.enum([
    'QUEUED',
    'STARTING',
    'RUNNING',
    'SUCCEEDED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
  ]),
  exitCode: z.number().int().nullish(),
});

const gitRepositoryStatusSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('OK'),
    repoId: z.string().min(1),
    branch: z.string().nullable(),
    headSha: z.string().nullable(),
    upstream: z.string().nullable(),
    ahead: z.number().int().nullable(),
    behind: z.number().int().nullable(),
    dirty: z.boolean(),
  }),
  z.object({
    state: z.literal('ERROR'),
    repoId: z.string().min(1),
    error: z.object({ code: z.string(), message: z.string() }),
  }),
]);

const gitStatusSchema = z.object({
  sandboxId: z.string().min(1),
  generation: z.string().min(1),
  sampledAt: z.string(),
  repositories: z.array(gitRepositoryStatusSchema),
});

const gitChangedFileSchema = z.object({
  filePath: z.string(),
  status: z.enum([
    'added',
    'modified',
    'deleted',
    'renamed',
    'copied',
    'type_changed',
    'untracked',
  ]),
  insertions: z.number().int().nullish(),
  deletions: z.number().int().nullish(),
  binary: z.boolean().nullish(),
  previousPath: z.string().nullish(),
  staged: z.boolean().nullish(),
});

const gitScopeSchema = z.enum(['uncommitted', 'committed', 'combined']);

const gitSampleSchema = {
  generation: z.string().nullish(),
  repoId: z.string().nullish(),
  scope: gitScopeSchema.nullish(),
  base: z.string().nullish(),
  headSha: z.string().min(1),
  mergeBaseSha: z.string().nullish(),
  truncated: z.boolean(),
};

const gitChangesSchema = z.object({
  ...gitSampleSchema,
  files: z.array(gitChangedFileSchema),
});

const gitDiffSchema = z.object({
  ...gitSampleSchema,
  path: z.string().min(1),
  patch: z.string(),
  binary: z.boolean(),
});

const gitCheckpointFieldsSchema = {
  checkpointSha: z.string().min(1),
  ref: z.string().min(1),
  headSha: z.string().min(1),
  branch: z.string().nullable(),
};

const gitOperationResultSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('FETCH'), headSha: z.string().nullable() }),
  z.object({
    type: z.literal('CHECKPOINT'),
    ...gitCheckpointFieldsSchema,
  }),
  z.object({
    type: z.literal('RESTORE_CHECKPOINT'),
    ...gitCheckpointFieldsSchema,
  }),
  z.object({
    type: z.literal('BRANCH_RENAME'),
    outcome: z.enum(['RENAMED', 'UNCHANGED', 'SKIPPED_PUBLISHED']),
    branch: z.string().min(1),
    previousBranch: z.string().nullable(),
    upstreamUnset: z.boolean(),
  }),
  z.object({
    type: z.literal('COMMIT'),
    headSha: z.string().min(1),
    parentSha: z.string().min(1),
    branch: z.string().min(1),
  }),
  z.object({
    type: z.literal('PUSH'),
    outcome: z.enum(['PUSHED', 'ALREADY_PUSHED']),
    headSha: z.string().min(1),
    branch: z.string().min(1),
    remoteShaBefore: z.string().nullable(),
    upstreamSet: z.boolean(),
    reconciled: z.boolean(),
  }),
  z.object({
    type: z.literal('PULL'),
    outcome: z.enum(['FAST_FORWARDED', 'UP_TO_DATE']),
    previousHeadSha: z.string().min(1),
    headSha: z.string().min(1),
  }),
]);

const gitOperationSchema = z.object({
  id: z.string().min(1),
  type: z.enum([
    'CHECKPOINT',
    'RESTORE_CHECKPOINT',
    'BRANCH_RENAME',
    'COMMIT',
    'PUSH',
    'PULL',
    'FETCH',
  ]),
  sandboxId: z.string().min(1),
  repoId: z.string().min(1),
  status: z.enum([
    'QUEUED',
    'STARTING',
    'RUNNING',
    'SUCCEEDED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
  ]),
  result: gitOperationResultSchema.nullish(),
  error: z
    .object({
      code: z.string().min(1),
      message: z.string(),
      details: z.unknown().optional(),
    })
    .nullish(),
});

const cumulativeCounterSchema = z
  .union([
    z.string().regex(/^\d+$/),
    z
      .number()
      .refine(Number.isSafeInteger)
      .refine((value) => value >= 0),
    z.null(),
  ])
  .transform((value) => (value === null ? null : BigInt(value)));

const sandboxUsageSchema = z.object({
  id: z.string().uuid(),
  status: z.string(),
  billingGenerationId: z.string().uuid().nullable(),
  usageStatus: z.enum([
    'NOT_STARTED',
    'ACCUMULATING',
    'FINALIZED',
    'UNAVAILABLE',
  ]),
  activeCpuUsageMs: cumulativeCounterSchema,
  runningDurationMs: cumulativeCounterSchema,
  networkIngressBytes: cumulativeCounterSchema,
  networkEgressBytes: cumulativeCounterSchema,
  costUsd: z.string().nullable(),
});

const sandboxUsageListSchema = z.array(sandboxUsageSchema);

const nullableTextSchema = z.string().nullish().catch(null);
const DECIMAL_STRING = /^\d+$/;
const DECIMAL_USD = /^\d+(\.\d+)?$/;

const agentTaskSchema = z.object({
  taskId: z.string().min(1),
  stateVersion: z.string().regex(DECIMAL_STRING),
  parentTaskId: nullableTextSchema,
  spawnTurnId: nullableTextSchema,
  spawnToolCallId: nullableTextSchema,
  kind: nullableTextSchema,
  harness: nullableTextSchema,
  status: nullableTextSchema,
  stopReason: nullableTextSchema,
  native: z.record(z.string(), z.unknown()).nullish().catch(null),
  title: nullableTextSchema,
  description: nullableTextSchema,
  prompt: nullableTextSchema,
  subagentType: nullableTextSchema,
  model: z
    .object({ id: z.string().min(1), label: z.string().nullish().catch(null) })
    .nullish()
    .catch(null),
  thinkingEffort: nullableTextSchema,
  approvalPending: z.boolean().catch(false),
  background: z.boolean().catch(false),
  usage: usageSchema,
  costUsd: z.string().regex(DECIMAL_USD).nullish().catch(null),
  summary: nullableTextSchema,
  progress: nullableTextSchema,
  outputTail: nullableTextSchema,
  error: z
    .object({ code: z.string(), message: z.string() })
    .nullish()
    .catch(null),
  stoppable: z.boolean().optional().catch(undefined),
  createdAt: nullableTextSchema,
  startedAt: nullableTextSchema,
  updatedAt: nullableTextSchema,
  completedAt: nullableTextSchema,
});

function maskedTaskText(value: string | null | undefined): string | null {
  return value ? redactToolCallInputText(value) : null;
}

function oneOf<T extends string>(
  values: readonly T[],
  value: string | null,
): T | undefined {
  return values.find((candidate) => candidate === value);
}

function epochMs(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function parseCoreAgentTask(
  data: unknown,
): CloudWireParseResult<CloudAgentTask> {
  const parsed = agentTaskSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const raw = parsed.data;
  return {
    ok: true,
    value: {
      taskId: raw.taskId,
      parentTaskId: raw.parentTaskId || null,
      spawnTurnId: raw.spawnTurnId || null,
      spawnToolCallId: raw.spawnToolCallId || null,
      kind: oneOf(AGENT_TASK_KINDS, raw.kind ?? null) ?? 'unknown',
      harness: oneOf(AGENT_TASK_HARNESSES, raw.harness ?? null) ?? 'unknown',
      native: readAgentTaskNativeIds(raw.native),
      title: maskedTaskText(raw.title),
      description: maskedTaskText(raw.description),
      prompt:
        maskedTaskText(raw.prompt)?.slice(0, AGENT_TASK_PROMPT_MAX_CHARS) ||
        null,
      subagentType: raw.subagentType || null,
      model: raw.model
        ? {
            id: raw.model.id,
            ...(raw.model.label ? { label: raw.model.label } : {}),
          }
        : null,
      thinkingEffort: raw.thinkingEffort || null,
      status: oneOf(AGENT_TASK_STATUSES, raw.status ?? null) ?? 'unknown',
      approvalPending: raw.approvalPending,
      stopReason:
        oneOf(AGENT_TASK_STOP_REASONS, raw.stopReason ?? null) ?? null,
      background: raw.background,
      usage: readUsage(raw.usage) ?? null,
      costUsd: raw.costUsd ?? null,
      summary: raw.summary?.slice(0, AGENT_TASK_SUMMARY_MAX_CHARS) || null,
      ...(raw.progress
        ? { progress: raw.progress.slice(0, AGENT_TASK_SUMMARY_MAX_CHARS) }
        : {}),
      outputTail: raw.outputTail
        ? raw.outputTail.length > AGENT_TASK_OUTPUT_TAIL_MAX_CHARS
          ? raw.outputTail.slice(-AGENT_TASK_OUTPUT_TAIL_MAX_CHARS)
          : raw.outputTail
        : null,
      error: raw.error ?? null,
      ...(raw.stoppable === undefined ? {} : { stoppable: raw.stoppable }),
      createdAtMs: epochMs(raw.createdAt ?? null),
      startedAtMs: epochMs(raw.startedAt ?? null),
      updatedAtMs: epochMs(raw.updatedAt ?? null),
      completedAtMs: epochMs(raw.completedAt ?? null),
      stateVersion: raw.stateVersion,
    },
  };
}

export function parseCloudAgentTaskDto(
  value: unknown,
): CloudAgentTask | undefined {
  const row = parseAgentTaskRow(value);
  return row === undefined ? undefined : maskCoreAgentTaskRow(row);
}

const startFrameSchema = z.object({
  turnId: z.string().nullish().catch(null),
  taskId: z.string().nullish().catch(null),
  role: z.string().nullish().catch(null),
  sourceKey: z.string().nullish().catch(null),
});

const deltaFrameSchema = z.object({
  taskId: z.string().nullish().catch(null),
  sourceKey: z.string().nullish().catch(null),
  textDelta: z.string().nullish().catch(null),
});

const finishFrameSchema = z.object({
  taskId: z.string().nullish().catch(null),
  sourceKey: z.string().nullish().catch(null),
  finishReason: z.string().min(1).nullish().catch(null),
  model: coreModelRefSchema,
  usage: usageSchema,
  cost: finishCostSchema,
  finalMessage: z
    .object({
      content: z.unknown(),
      contentBlocks: assistantContentBlocksSchema,
    })
    .nullish()
    .catch(null),
  messageId: z.string().min(1).nullish().catch(null),
  thinking: thinkingSchema,
});

const errorFrameSchema = z.object({
  errorCode: z.string().nullish().catch(null),
  message: z.string().nullish().catch(null),
  errorMessage: z.string().nullish().catch(null),
});

const toolFrameSchema = z.object({
  taskId: z.string().nullish().catch(null),
  toolCallId: z.string().nullish().catch(null),
  toolName: z.string().nullish().catch(null),
  modelToolName: z.string().nullish().catch(null),
  args: z.unknown(),
  result: z.unknown(),
  status: z.string().nullish().catch(null),
  error: z.unknown(),
  sourceKey: z.string().nullish().catch(null),
});

const reasoningFrameSchema = z.object({
  taskId: z.string().nullish().catch(null),
  sourceKey: z.string().nullish().catch(null),
  reasoningDelta: z.string().nullish().catch(null),
  delta: z.string().nullish().catch(null),
});

const nonEmptyStringList = z.unknown().transform((value) => {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter(
    (item): item is string =>
      typeof item === 'string' && item.trim().length > 0,
  );
  return strings.length > 0 ? strings : undefined;
});

const harnessWarningSchema = z.object({
  warningCode: z.string().trim().min(1),
  warningMessage: z.string().trim().min(1).optional(),
  warnings: nonEmptyStringList,
  filenames: nonEmptyStringList,
  sourceKey: z.string().min(1).optional().catch(undefined),
});

const harnessEventSchema = z.object({
  kind: z.string(),
  sourceKey: z.string().nullish().catch(null),
  trigger: z.string().nullish().catch(null),
  summary: z.string().nullish().catch(null),
  tokensBefore: tokenCountSchema,
  tokensAfter: tokenCountSchema,
  status: z.unknown(),
});

function readHarnessEvent(data: unknown): CloudHarnessEvent | undefined {
  const parsed = harnessEventSchema.safeParse(data);
  if (!parsed.success) return undefined;
  const raw = parsed.data;
  const sourceKey = raw.sourceKey ? { sourceKey: raw.sourceKey } : {};
  if (raw.kind === 'compaction') {
    const trigger = raw.trigger?.trim();
    const summary = raw.summary?.trim();
    const tokensBefore = readTokenCount(raw.tokensBefore);
    const tokensAfter = readTokenCount(raw.tokensAfter);
    return {
      kind: 'compaction',
      ...(trigger ? { trigger } : {}),
      ...(summary ? { summary } : {}),
      ...(tokensBefore === undefined ? {} : { tokensBefore }),
      ...(tokensAfter === undefined ? {} : { tokensAfter }),
      ...sourceKey,
    };
  }
  if (raw.kind === 'status') {
    if (raw.status === 'compacting') {
      return { kind: 'status', status: 'compacting', ...sourceKey };
    }
    if (raw.status === null) {
      return { kind: 'status', status: null, ...sourceKey };
    }
    return undefined;
  }
  return undefined;
}

export function parseCloudAgentTaskErrors(
  value: unknown,
): CloudAgentTaskError[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const error = readAgentTaskError({
      ...entry,
      kind: 'task_error',
      errorMessage: entry.message,
    });
    return error === undefined ? [] : [error];
  });
}

const agentTaskErrorSchema = z.object({
  kind: z.literal('task_error'),
  taskId: z.string().min(1),
  sourceKey: z.string().min(1).nullish().catch(null),
  errorCode: z.string().min(1).nullish().catch(null),
  errorMessage: z.string().min(1),
  occurredAtMs: z.number().finite().nullish().catch(null),
});

function readAgentTaskError(data: unknown): CloudAgentTaskError | undefined {
  const parsed = agentTaskErrorSchema.safeParse(data);
  if (!parsed.success) return undefined;
  const raw = parsed.data;
  return {
    taskId: raw.taskId,
    ...(raw.sourceKey ? { sourceKey: raw.sourceKey } : {}),
    ...(raw.errorCode ? { errorCode: raw.errorCode } : {}),
    message: raw.errorMessage,
    ...(raw.occurredAtMs == null ? {} : { occurredAtMs: raw.occurredAtMs }),
  };
}

function toHarnessWarning(
  parsed: z.infer<typeof harnessWarningSchema>,
): CloudHarnessWarning {
  return {
    warningCode: parsed.warningCode,
    ...(parsed.warningMessage === undefined
      ? {}
      : { warningMessage: parsed.warningMessage }),
    ...(parsed.warnings === undefined ? {} : { warnings: parsed.warnings }),
    ...(parsed.filenames === undefined ? {} : { filenames: parsed.filenames }),
    ...(parsed.sourceKey === undefined ? {} : { sourceKey: parsed.sourceKey }),
  };
}

const sessionEventSchema = z.object({
  taskId: z.string().nullish().catch(null),
  seq: z.union([z.string(), z.number()]).transform(String),
  type: z.string(),
  payload: z.unknown(),
  occurredAt: z.string().nullish().catch(null),
});

function toolValueText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

const CLAMPED_FAILURE_ENVELOPE =
  /^\{\s*"(?:isError"\s*:\s*true|success"\s*:\s*false)\b/;

function toolResultBodyFailed(result: Record<string, unknown>): boolean {
  return (
    result.status === 'failed' ||
    result.status === 'error' ||
    result.success === false ||
    (Object.hasOwn(result, 'error') && result.error != null)
  );
}

function failureText(body: Record<string, unknown>): string | undefined {
  const direct = firstString(body, ['errorText', 'stderr', 'message']);
  if (direct !== undefined) return direct;
  const error = body.error;
  if (typeof error === 'string' && error.length > 0) return error;
  return isRecord(error)
    ? firstString(error, ['message', 'error', 'code'])
    : undefined;
}

function commandOutput(body: Record<string, unknown>): string | undefined {
  return typeof body.output === 'string' &&
    (typeof body.exitCode === 'number' || body.exitCode === null)
    ? body.output
    : undefined;
}

function resolveToolOutput(value: unknown): {
  output: string;
  isError: boolean;
} {
  if (isRecord(value)) {
    const failed = toolResultBodyFailed(value)
      ? value
      : value.isError === true
        ? value
        : isRecord(value.result) && toolResultBodyFailed(value.result)
          ? value.result
          : undefined;
    if (failed !== undefined) {
      return {
        output:
          failureText(failed) ?? commandOutput(failed) ?? toolValueText(value),
        isError: true,
      };
    }
    return {
      output: commandOutput(value) ?? toolValueText(value),
      isError: false,
    };
  }
  const output = toolValueText(value);
  return { output, isError: CLAMPED_FAILURE_ENVELOPE.test(output) };
}

function toolNameOf(raw: z.infer<typeof toolFrameSchema>): string | undefined {
  return raw.modelToolName ?? raw.toolName ?? undefined;
}

const AGENT_SPAWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Agent',
  'Task',
  'spawnAgent',
  'spawn_agent',
]);

export function isAgentSpawnToolName(toolName: string): boolean {
  return AGENT_SPAWN_TOOL_NAMES.has(toolName);
}

const CODEX_COLLAB_MAX_ENTRIES = 256;
const CODEX_COLLAB_TEXT_MAX_CHARS = 256;
const CODEX_RECEIVER_FIELDS = [
  'nickname',
  'role',
  'agentPath',
  'model',
  'reasoningEffort',
] as const;

function codexCollabTool(
  toolName: string | undefined,
): CloudCodexCollabTool | undefined {
  if (toolName === 'spawn_agent') return 'spawnAgent';
  return CLOUD_CODEX_COLLAB_TOOLS.find((tool) => tool === toolName);
}

function codexText(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= CODEX_COLLAB_TEXT_MAX_CHARS
    ? value
    : undefined;
}

function codexIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const item of value) {
    const id = codexText(item);
    if (id !== undefined) ids.add(id);
    if (ids.size >= CODEX_COLLAB_MAX_ENTRIES) break;
  }
  return [...ids];
}

function codexStates(value: unknown): Record<string, CodexAgentState> {
  const states: Record<string, CodexAgentState> = {};
  if (!isRecord(value)) return states;
  let count = 0;
  for (const [id, state] of Object.entries(value)) {
    if (count >= CODEX_COLLAB_MAX_ENTRIES) break;
    if (codexText(id) === undefined || !isRecord(state)) continue;
    const status = codexText(state.status);
    const message = state.message;
    if (
      status === undefined ||
      (message !== undefined && message !== null && typeof message !== 'string')
    )
      continue;
    states[id] = {
      status,
      ...(message === undefined ? {} : { message }),
    };
    count += 1;
  }
  return states;
}

function codexReceivers(
  value: unknown,
): Record<string, CodexAgentReceiver> | undefined {
  if (!isRecord(value)) return undefined;
  const receivers: Record<string, CodexAgentReceiver> = {};
  let count = 0;
  for (const [id, raw] of Object.entries(value)) {
    if (count >= CODEX_COLLAB_MAX_ENTRIES) break;
    if (codexText(id) === undefined || !isRecord(raw)) continue;
    const receiver: { -readonly [K in keyof CodexAgentReceiver]?: string } = {};
    for (const field of CODEX_RECEIVER_FIELDS) {
      const text = codexText(raw[field]);
      if (text !== undefined) receiver[field] = text;
    }
    if (Object.keys(receiver).length === 0) continue;
    receivers[id] = receiver;
    count += 1;
  }
  return Object.keys(receivers).length > 0 ? receivers : undefined;
}

function codexCollabOf(
  tool: CloudCodexCollabTool | undefined,
  record: Record<string, unknown>,
): CloudCodexCollab {
  const senderThreadId = codexText(record.senderThreadId);
  const prompt =
    typeof record.prompt === 'string' && record.prompt.length > 0
      ? redactToolCallInputText(record.prompt).slice(
          0,
          AGENT_TASK_PROMPT_MAX_CHARS,
        )
      : undefined;
  const model = codexText(record.model);
  const reasoningEffort = codexText(record.reasoningEffort);
  const status = codexText(record.status);
  const receiverAgents = codexReceivers(record.receiverAgents);
  return {
    ...(tool === undefined ? {} : { tool }),
    ...(senderThreadId === undefined ? {} : { senderThreadId }),
    receiverThreadIds: codexIds(record.receiverThreadIds),
    receiverTaskIds: codexIds(record.receiverTaskIds),
    ...(prompt === undefined ? {} : { prompt }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(status === undefined ? {} : { status }),
    agentsStates: codexStates(record.agentsStates),
    ...(receiverAgents === undefined ? {} : { receiverAgents }),
  };
}

function readCodexCollab(
  toolName: string | undefined,
  value: unknown,
): CloudCodexCollab | undefined {
  const tool = codexCollabTool(toolName);
  if (toolName !== undefined && tool === undefined) return undefined;
  const record = spawnArgs(value);
  if (record === undefined) return undefined;
  if (tool === 'spawnAgent') return codexCollabOf(tool, record);
  if (!Array.isArray(record.receiverThreadIds)) return undefined;
  if (
    tool === undefined &&
    typeof record.status !== 'string' &&
    !isRecord(record.agentsStates)
  )
    return undefined;
  return codexCollabOf(tool, record);
}

export function readCodexCollabEvidence(
  toolName: string | undefined,
  value: unknown,
): CloudCodexCollab | undefined {
  return readCodexCollab(toolName, value);
}

export function parseCloudCodexCollabDto(
  value: unknown,
): CloudCodexCollab | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value.receiverThreadIds) ||
    !Array.isArray(value.receiverTaskIds)
  )
    return undefined;
  const tool =
    value.tool === undefined
      ? undefined
      : CLOUD_CODEX_COLLAB_TOOLS.find((name) => name === value.tool);
  if (value.tool !== undefined && tool === undefined) return undefined;
  return codexCollabOf(tool, value);
}

export function parseCloudAgentTaskDtoList(
  value: unknown,
): readonly CloudAgentTask[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tasks: CloudAgentTask[] = [];
  for (const item of value) {
    const task = parseCloudAgentTaskDto(item);
    if (task !== undefined) tasks.push(task);
    if (tasks.length >= CODEX_COLLAB_MAX_ENTRIES) break;
  }
  return tasks.length > 0 ? tasks : undefined;
}

function spawnArgText(
  args: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return null;
}

function spawnArgs(args: unknown): Record<string, unknown> | undefined {
  if (isRecord(args)) return args;
  if (typeof args !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(args);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readAgentSpawn(
  toolName: string,
  args: unknown,
): CloudAgentSpawn | undefined {
  if (!AGENT_SPAWN_TOOL_NAMES.has(toolName)) return undefined;
  const record = spawnArgs(args);
  if (record === undefined) return undefined;
  const prompt = spawnArgText(record, ['prompt', 'message']);
  return {
    subagentType: spawnArgText(record, ['subagent_type', 'agent_type']),
    description: spawnArgText(record, ['description']),
    prompt:
      prompt === null ? null : prompt.slice(0, AGENT_TASK_PROMPT_MAX_CHARS),
    runInBackground: record.run_in_background === true,
    model: spawnArgText(record, ['model']),
  };
}

export function agentTaskSpawnKey(
  parentTaskId: string | null,
  toolCallId: string,
  turnKey?: string,
): string {
  const scope =
    parentTaskId === null
      ? `turn:${turnKey ?? ''}`
      : `task:${parentTaskId}\u0000turn:${turnKey ?? ''}`;
  return `${scope}\u0000${toolCallId}`;
}

export function agentTaskTurnSpawnKeys(
  task: Pick<
    CloudAgentTask,
    'parentTaskId' | 'spawnToolCallId' | 'spawnTurnId'
  >,
  sourceKey: string | undefined,
  sourceKeysByTurnId: ReadonlyMap<string, string>,
): string[] {
  const { parentTaskId, spawnToolCallId } = task;
  if (spawnToolCallId === null) return [];
  const identity = agentTaskTurnIdentity(
    sourceKey,
    task.spawnTurnId,
    sourceKeysByTurnId,
  );
  const turnKeys =
    identity === undefined || parentTaskId === null
      ? [identity]
      : [identity, agentTaskSourceKey(identity, parentTaskId)];
  return turnKeys.map((turnKey) =>
    agentTaskSpawnKey(parentTaskId, spawnToolCallId, turnKey),
  );
}

export function agentTaskTurnIdentity(
  sourceKey: string | undefined,
  turnId: string | null | undefined,
  sourceKeysByTurnId: ReadonlyMap<string, string>,
): string | undefined {
  return (
    sourceKey ??
    (turnId == null ? undefined : (sourceKeysByTurnId.get(turnId) ?? turnId))
  );
}

function toToolCall(raw: z.infer<typeof toolFrameSchema>): CloudCoreToolCall {
  const toolName = toolNameOf(raw) ?? 'tool';
  const input = redactToolCallInput(toolValueText(raw.args));
  const agentSpawn = readAgentSpawn(toolName, input);
  const codexCollab = readCodexCollab(toolNameOf(raw), input);
  return {
    ...(raw.toolCallId ? { toolCallId: raw.toolCallId } : {}),
    toolName,
    input,
    ...(raw.sourceKey ? { sourceKey: raw.sourceKey } : {}),
    ...(raw.taskId ? { taskId: raw.taskId } : {}),
    ...(agentSpawn ? { agentSpawn } : {}),
    ...(codexCollab ? { codexCollab } : {}),
  };
}

function toToolResult(
  raw: z.infer<typeof toolFrameSchema>,
): CloudCoreToolResult {
  const resolved = resolveToolOutput(raw.result);
  const aborted = typeof raw.status === 'string' && raw.status !== 'succeeded';
  const errorText =
    raw.error === undefined ? undefined : toolValueText(raw.error);
  const toolName = toolNameOf(raw);
  const codexCollab = readCodexCollab(toolName, raw.result);
  return {
    ...(raw.toolCallId ? { toolCallId: raw.toolCallId } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    output:
      aborted && resolved.output.length === 0 && errorText
        ? errorText
        : resolved.output,
    isError: resolved.isError || aborted,
    ...(raw.sourceKey ? { sourceKey: raw.sourceKey } : {}),
    ...(raw.taskId ? { taskId: raw.taskId } : {}),
    ...(codexCollab ? { codexCollab } : {}),
  };
}

const finiteNumberSchema = z.number().finite();
const sessionFileEntryBaseSchema = z.object({
  name: z.string(),
  path: z.string(),
  size: finiteNumberSchema.nullable(),
});
const sessionFileEntrySchema = z.discriminatedUnion('type', [
  sessionFileEntryBaseSchema.extend({
    type: z.literal('file'),
    mtimeMs: finiteNumberSchema,
  }),
  sessionFileEntryBaseSchema.extend({
    type: z.literal('directory'),
    mtimeMs: finiteNumberSchema,
  }),
  sessionFileEntryBaseSchema.extend({
    type: z.literal('symlink'),
    mtimeMs: finiteNumberSchema.nullable(),
  }),
  sessionFileEntryBaseSchema.extend({
    type: z.literal('other'),
    mtimeMs: finiteNumberSchema.nullable(),
  }),
]);
const sessionFileListingSchema = z.object({
  path: z.string(),
  absolutePath: z.string().optional(),
  entries: z.array(sessionFileEntrySchema),
  truncated: z.boolean(),
});
const sessionFileContentSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']),
  size: finiteNumberSchema,
  mtimeMs: finiteNumberSchema,
  truncated: z.boolean(),
  binary: z.boolean(),
});
const sessionFileWriteResultSchema = z.object({
  path: z.string(),
  size: finiteNumberSchema,
  mtimeMs: finiteNumberSchema,
  created: z.boolean(),
});
const sessionPathMutationResultSchema = z.object({
  path: z.string(),
  kind: z.enum(['create', 'mkdir', 'delete', 'rename']),
  fromPath: z.string().optional(),
  mtimeMs: finiteNumberSchema.optional(),
  size: finiteNumberSchema.optional(),
  createdParentPaths: z.array(z.string()).optional(),
});

export interface CoreSessionFileSearchRequest {
  readonly root: string;
  readonly excludeRoots?: readonly string[];
  readonly gitAware: boolean;
  readonly query: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly excludeGlobs?: readonly string[];
  readonly deferGlobs?: readonly string[];
  readonly caseSensitive: boolean;
  readonly limit: number;
  readonly maxResultBytes: number;
  readonly extraBytesPerMatch?: number;
  readonly revision?: string;
  readonly cursor?: string;
}

export interface CoreSessionFileSearchPage {
  readonly matches: readonly {
    readonly path: string;
    readonly name: string;
    readonly isIgnored: boolean;
  }[];
  readonly nextCursor: string | null;
  readonly truncated: boolean;
}

const sessionFileSearchPageSchema = z.object({
  matches: z.array(
    z.object({
      path: z.string().min(1),
      name: z.string().min(1),
      isIgnored: z.boolean(),
    }),
  ),
  nextCursor: z.string().min(1).nullable(),
  truncated: z.boolean(),
});

export function parseCoreSessionFileSearchPage(
  value: unknown,
): CloudWireParseResult<CoreSessionFileSearchPage> {
  const parsed = sessionFileSearchPageSchema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, issue: issueOf(parsed.error) };
}

const sessionFileIndexSchema = z.object({
  paths: z.array(z.string()),
  truncated: z.boolean(),
});

export function parseCoreSessionFileIndex(
  value: unknown,
): CloudWireParseResult<CloudSessionFileIndex> {
  const parsed = sessionFileIndexSchema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, issue: issueOf(parsed.error) };
}

export function parseCoreSessionFileListing(
  value: unknown,
): CloudWireParseResult<CloudSessionFileListing> {
  const parsed = sessionFileListingSchema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, issue: issueOf(parsed.error) };
}

export function parseCoreSessionFileContent(
  value: unknown,
): CloudWireParseResult<CloudSessionFileContent> {
  const parsed = sessionFileContentSchema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, issue: issueOf(parsed.error) };
}

export function parseCoreSessionFileWriteResult(
  value: unknown,
): CloudWireParseResult<CloudSessionFileWriteResult> {
  const parsed = sessionFileWriteResultSchema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, issue: issueOf(parsed.error) };
}

export function parseCoreSessionPathMutationResult(
  value: unknown,
): CloudWireParseResult<CloudSessionPathMutationResult> {
  const parsed = sessionPathMutationResultSchema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, issue: issueOf(parsed.error) };
}

function firstString(
  source: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = source[key];
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function issueOf(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return 'malformed core payload';
  const path = first.path.join('.');
  return path.length > 0 ? `${path}: ${first.message}` : first.message;
}

function toArtifact(raw: z.infer<typeof artifactSchema>): CloudCoreArtifact {
  const payload = raw.payload ?? {};
  const named = firstString(payload, FILE_NAME_KEYS);
  const name =
    named?.replace(/^\/+/, '') ??
    raw.label ??
    firstString(payload, TITLE_KEYS) ??
    `artifact-${raw.toolCallId}`;
  const content = firstString(payload, CONTENT_KEYS);
  const size = Number(raw.sizeBytes);
  return {
    id: raw.id,
    toolCallId: raw.toolCallId,
    artifactIndex: raw.artifactIndex,
    kind: raw.kind,
    label: raw.label ?? name,
    storageKind: raw.storageKind === 'blob' ? 'blob' : 'inline',
    sizeBytes: Number.isFinite(size) ? size : undefined,
    file: { name, content },
    metadata: Object.keys(payload).length > 0 ? payload : undefined,
  };
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const texts: string[] = [];
  for (const part of content) {
    const parsed = textPartSchema.safeParse(part);
    if (!parsed.success) continue;
    if (parsed.data.type !== 'text') continue;
    if (typeof parsed.data.text !== 'string') continue;
    texts.push(parsed.data.text);
  }
  return texts.join('\n\n');
}

export function classifyCost(
  role: CloudCoreMessage['role'],
  costUsd: unknown,
  incurredCostUsd: unknown,
  copiedHistoricalCostUsd: unknown,
): CloudCoreCost {
  if (
    copiedHistoricalCostUsd !== null &&
    copiedHistoricalCostUsd !== undefined
  ) {
    return { kind: 'zero' };
  }
  const raw = incurredCostUsd ?? costUsd;
  if (role !== 'ASSISTANT') return { kind: 'zero' };
  if (raw === null || raw === undefined) return { kind: 'pending' };
  if (typeof raw === 'string' && raw.trim().length === 0) {
    return { kind: 'pending' };
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return { kind: 'invalid', raw };
  }
  const trimmed = typeof raw === 'number' ? String(raw) : raw.trim();
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric < 0) return { kind: 'invalid', raw };
  if (numeric === 0) return { kind: 'zero' };
  return { kind: 'billable', costUsd: trimmed };
}

const CONTEXT_ATTACHMENT_KINDS: ReadonlySet<unknown> = new Set([
  'user-image',
  'user-file',
]);

export function coreUserMessageAttachments(
  attachments: unknown,
  additionalContext: unknown,
): RemoteControlChatMessageAttachment[] | undefined {
  const items = additionalContext;
  return (
    readRemoteControlChatMessageAttachments(attachments) ??
    (Array.isArray(items)
      ? readRemoteControlChatMessageAttachments(
          items.flatMap((item: unknown) => {
            if (typeof item !== 'object' || item === null) return [];
            const attachment: unknown = Reflect.get(item, 'attachment');
            return CONTEXT_ATTACHMENT_KINDS.has(Reflect.get(item, 'kind')) &&
              typeof attachment === 'object' &&
              attachment !== null &&
              Reflect.get(attachment, 'storageKind') === 'blob'
              ? [attachment]
              : [];
          }),
        )
      : undefined)
  );
}

export function parseCoreMessage(
  data: unknown,
): CloudWireParseResult<CloudCoreMessage> {
  const parsed = messageSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const raw = parsed.data;
  const createdAtMs = raw.createdAt ? Date.parse(raw.createdAt) : Number.NaN;
  const artifacts: CloudCoreArtifact[] = [];
  for (const candidate of raw.artifacts) {
    const artifact = parseCoreArtifact(candidate);
    if (artifact.ok) artifacts.push(artifact.value);
  }
  const reasoningText = readReasoningText(raw.thinking);
  const attachments =
    raw.role === 'USER'
      ? coreUserMessageAttachments(raw.attachments, raw.additionalContext)
      : undefined;
  const watcherFired =
    raw.role === 'USER'
      ? cloudWatcherFiredFromContext(raw.additionalContext)
      : undefined;
  const agentSent =
    raw.role === 'USER' ? agentSentFromCoreSender(raw.sender) : undefined;
  const masked = maskCoreTaskUserMessage(raw, { inTask: false });
  return {
    ok: true,
    value: {
      id: raw.id,
      ...(raw.turnId ? { turnId: raw.turnId } : {}),
      ...(raw.clientRequestId === undefined
        ? {}
        : { clientRequestId: raw.clientRequestId }),
      sequence: raw.seq,
      role: raw.role,
      text: flattenContent(masked.content),
      ...(masked.contentBlocks !== undefined
        ? { contentBlocks: masked.contentBlocks }
        : {}),
      ...(attachments === undefined ? {} : { attachments }),
      ...(watcherFired === undefined ? {} : { watcherFired }),
      ...(agentSent === undefined ? {} : { agentSent }),
      cost: classifyCost(
        raw.role,
        raw.costUsd,
        raw.incurredCostUsd,
        raw.copiedHistoricalCostUsd,
      ),
      model: readModelRef(raw.model),
      ...((): { usage?: CloudCoreUsage } => {
        const usage = readUsage(raw.usage);
        return usage === undefined ? {} : { usage };
      })(),
      costBilledViaLlmProxy: raw.costBilledViaLlmProxy,
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
      artifacts,
      ...(raw.taskId ? { taskId: raw.taskId } : {}),
      ...(raw.sourceKey ? { sourceKey: raw.sourceKey } : {}),
      ...(reasoningText !== undefined ? { reasoningText } : {}),
    },
  };
}

export interface CloudCoreSessionEventPage {
  readonly events: readonly CloudCoreSessionEvent[];
  readonly pageSize: number;
  readonly lastSeq?: string;
}

function rowSeq(item: unknown): string | undefined {
  if (!isRecord(item)) return undefined;
  const seq = item.seq;
  if (typeof seq === 'string') return seq;
  return typeof seq === 'number' && Number.isFinite(seq)
    ? String(seq)
    : undefined;
}

export function parseCoreSessionEvents(
  data: unknown,
): CloudWireParseResult<CloudCoreSessionEventPage> {
  const items = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.items)
      ? data.items
      : undefined;
  if (items === undefined) {
    return { ok: false, issue: 'expected an event array' };
  }
  const events: CloudCoreSessionEvent[] = [];
  for (const item of items) {
    const parsed = sessionEventSchema.safeParse(item);
    if (!parsed.success) continue;
    const occurredAtMs = parsed.data.occurredAt
      ? Date.parse(parsed.data.occurredAt)
      : Number.NaN;
    events.push({
      seq: parsed.data.seq,
      type: parsed.data.type,
      payload: parsed.data.payload,
      ...(parsed.data.taskId ? { taskId: parsed.data.taskId } : {}),
      ...(Number.isFinite(occurredAtMs) ? { occurredAtMs } : {}),
    });
  }
  let lastSeq: string | undefined;
  for (let index = items.length - 1; index >= 0 && !lastSeq; index -= 1) {
    lastSeq = rowSeq(items[index]);
  }
  return {
    ok: true,
    value: {
      events,
      pageSize: items.length,
      ...(lastSeq !== undefined ? { lastSeq } : {}),
    },
  };
}

export function parseCoreTerminalTranscriptTail(
  data: unknown,
): CloudWireParseResult<CloudCoreTerminalTranscriptTail> {
  const parsed = terminalTranscriptTailSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };

  const messages: CloudCoreMessage[] = [];
  for (const candidate of parsed.data.items) {
    if (candidate.message === null) continue;
    const message = parseCoreMessage(candidate.message);
    if (!message.ok) return message;
    if (
      candidate['@type'] === 'agent_session_transcript_assistant_turn' &&
      message.value.role !== 'ASSISTANT'
    ) {
      return {
        ok: false,
        issue: 'assistant transcript turn did not contain an assistant message',
      };
    }
    messages.push(message.value);
  }

  const terminalMessage = messages.at(-1);
  if (
    terminalMessage &&
    terminalMessage.sequence?.toString() !== parsed.data.messageWatermark
  ) {
    return {
      ok: false,
      issue: 'terminal message sequence did not match the message watermark',
    };
  }

  return {
    ok: true,
    value: {
      messages,
      terminalStable: parsed.data.terminalStable,
      messageWatermark: parsed.data.messageWatermark,
    },
  };
}

export function coreSessionEventToolActivity(
  event: CloudCoreSessionEvent,
): CloudCoreToolActivity | undefined {
  if (event.type !== 'tool.call' && event.type !== 'tool.result') {
    return undefined;
  }
  const parsed = toolFrameSchema.safeParse(event.payload);
  if (!parsed.success) return undefined;
  const activity: CloudCoreToolActivity =
    event.type === 'tool.call'
      ? { kind: 'call', call: toToolCall(parsed.data) }
      : { kind: 'result', result: toToolResult(parsed.data) };
  const rowTaskId = parsed.data.taskId ? undefined : event.taskId;
  if (rowTaskId === undefined) return activity;
  return activity.kind === 'call'
    ? { kind: 'call', call: { ...activity.call, taskId: rowTaskId } }
    : { kind: 'result', result: { ...activity.result, taskId: rowTaskId } };
}

export function coreSessionEventHarnessWarning(
  event: CloudCoreSessionEvent,
): CloudHarnessWarning | undefined {
  if (event.type !== 'harness.warning') return undefined;
  const parsed = harnessWarningSchema.safeParse(event.payload);
  return parsed.success ? toHarnessWarning(parsed.data) : undefined;
}

export function coreSessionEventTaskError(
  event: CloudCoreSessionEvent,
): CloudAgentTaskError | undefined {
  if (event.type !== 'harness.event' || !isRecord(event.payload))
    return undefined;
  return readAgentTaskError({
    ...event.payload,
    taskId: event.taskId ?? event.payload.taskId,
    occurredAtMs: event.occurredAtMs,
  });
}

export function coreSessionEventTaskMessage(
  event: CloudCoreSessionEvent,
): CloudCoreMessage | undefined {
  if (event.type !== 'message.finish' || !isRecord(event.payload))
    return undefined;
  const frame = parseWireFrame(event.type, {
    ...event.payload,
    taskId: event.payload.taskId ?? event.taskId,
  });
  if (frame.type !== 'message.finish') return undefined;
  const taskId = frame.taskId;
  if (
    taskId === undefined ||
    frame.messageId === undefined ||
    frame.contentBlocks === undefined
  )
    return undefined;
  return {
    id: frame.messageId,
    taskId,
    role: 'ASSISTANT',
    text: frame.finalText ?? '',
    contentBlocks: frame.contentBlocks,
    cost: { kind: 'zero' },
    costBilledViaLlmProxy: false,
    createdAtMs: event.occurredAtMs ?? 0,
    artifacts: [],
    ...(frame.sourceKey === undefined ? {} : { sourceKey: frame.sourceKey }),
  };
}

export function coreSessionEventHarnessEvent(
  event: CloudCoreSessionEvent,
): CloudHarnessEvent | undefined {
  if (event.type !== 'harness.event') return undefined;
  return readHarnessEvent(event.payload);
}

export function parseCoreArtifact(
  data: unknown,
): CloudWireParseResult<CloudCoreArtifact> {
  const parsed = artifactSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: toArtifact(parsed.data) };
}

export function parseCoreSessionDetail(
  data: unknown,
): CloudWireParseResult<CloudCoreSessionDetail> {
  const parsed = sessionDetailSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: {
      id: parsed.data.id,
      status: parsed.data.status,
      ...(parsed.data.protocolVersion === 2 ? { protocolVersion: 2 } : {}),
      ...(parsed.data.activeTurnId
        ? { activeTurnId: parsed.data.activeTurnId }
        : {}),
      ...(parsed.data.messages === undefined
        ? {}
        : { messageCount: parsed.data.messages.length }),
      ...(parsed.data.workflowRunId === undefined
        ? {}
        : { workflowRunId: parsed.data.workflowRunId }),
    },
  };
}

export function parseCoreAgentConversationReadiness(
  data: unknown,
): CloudWireParseResult<CloudCoreAgentConversationReadiness> {
  const parsed = agentConversationReadinessSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: parsed.data };
}

export function parseCoreSessionAttachment(
  data: unknown,
  expected: { accountId: string; sessionId: string },
): CloudWireParseResult<CoreSessionAttachment> {
  const parsed = sessionAttachmentSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const expectedPath = `/context-accounts/${encodeURIComponent(expected.accountId)}/agent-sessions/${encodeURIComponent(expected.sessionId)}/attachments/${encodeURIComponent(parsed.data.id)}/content`;
  if (parsed.data.contentPath !== expectedPath) {
    return {
      ok: false,
      issue: 'contentPath does not match the uploaded session attachment',
    };
  }
  return { ok: true, value: parsed.data };
}

export function parseCoreSessionDeliverable(
  data: unknown,
  expected: { accountId: string; sessionId: string },
): CloudWireParseResult<CloudCoreDeliverable> {
  const parsed = sessionDeliverableSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const expectedPath = `/context-accounts/${encodeURIComponent(expected.accountId)}/agent-sessions/${encodeURIComponent(expected.sessionId)}/deliverables/${encodeURIComponent(parsed.data.deliverableId)}/content`;
  if (parsed.data.contentPath !== expectedPath) {
    return {
      ok: false,
      issue: 'contentPath does not match the requested session deliverable',
    };
  }
  return { ok: true, value: parsed.data };
}

export function parseCoreSessionCancellation(
  data: unknown,
): CloudWireParseResult<CloudCoreSessionCancellation> {
  const parsed = sessionCancellationSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: {
      agentSessionId: parsed.data.agentSessionId,
      status: parsed.data.status,
    },
  };
}

export function parseCoreMissingCapabilityBlobs(
  data: unknown,
): CloudWireParseResult<readonly string[]> {
  const parsed = missingCapabilityBlobsSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: parsed.data.missing };
}

export function parseCoreBillingProfiles(
  data: unknown,
): CloudWireParseResult<readonly CloudCoreBillingProfile[]> {
  const parsed = billingProfileListSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: parsed.data.map((profile) => ({
      externalId: profile.id,
      name: profile.name,
    })),
  };
}

export function parseCoreSandboxTemplates(
  data: unknown,
): CloudWireParseResult<readonly CloudCoreSandboxTemplate[]> {
  const parsed = sandboxTemplateListSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: parsed.data.map((template) => ({
      externalId: template.id,
      name: template.name,
    })),
  };
}

export function parseCoreSandboxUsageList(
  data: unknown,
): CloudWireParseResult<readonly CloudCoreSandboxUsage[]> {
  const parsed = sandboxUsageListSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: parsed.data.map((usage) => ({
      coreSandboxId: usage.id,
      status: usage.status,
      billingGenerationId: usage.billingGenerationId,
      usageStatus: usage.usageStatus,
      activeCpuUsageMs: usage.activeCpuUsageMs,
      runningDurationMs: usage.runningDurationMs,
      networkIngressBytes: usage.networkIngressBytes,
      networkEgressBytes: usage.networkEgressBytes,
      costUsd: usage.costUsd,
    })),
  };
}

export function parseCoreSandboxTemplate(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxTemplate> {
  const parsed = sandboxTemplateSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: { externalId: parsed.data.id, name: parsed.data.name },
  };
}

export function parseCoreProjectSourceRepositories(
  data: unknown,
): CloudWireParseResult<readonly CloudCoreProjectSourceRepository[]> {
  const parsed = projectSourceRepositoryListSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: parsed.data.map((repository) => ({
      externalId: repository.id,
      githubRepositoryId: repository.githubRepositoryId,
      fullName: repository.fullName,
      owner: repository.owner,
      name: repository.name,
      private: repository.private,
      defaultBranch: repository.defaultBranch,
      accessStatus: repository.accessStatus,
    })),
  };
}

function recordedGithubRepositoryId(config: unknown): string | null {
  if (!isRecord(config)) return null;
  const recorded = config.githubRepositoryId;
  return isCanonicalGitHubId(recorded) ? recorded : null;
}

export function parseCoreProject(
  data: unknown,
): CloudWireParseResult<CloudCoreProject> {
  const parsed = coreProjectSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: {
      externalId: parsed.data.id,
      projectSourceId: parsed.data.contextAccountProjectSource.id,
      projectSourceType: parsed.data.contextAccountProjectSource.type,
      externalServiceSourceId: parsed.data.externalServiceSourceId,
      name: parsed.data.name,
      githubRepositoryId: recordedGithubRepositoryId(
        parsed.data.nonSensitiveConfig,
      ),
    },
  };
}

function toTemplateCommand(
  command: z.infer<typeof templateCommandSchema>,
): CloudCoreSandboxTemplateCommand {
  return {
    externalId: command.id,
    sortOrder: command.sortOrder,
    command: command.command,
    cwd: command.cwd ?? null,
    timeoutMs: command.timeoutMs ?? null,
    continueOnError: command.continueOnError,
  };
}

function toTemplateMount(
  mount: z.infer<typeof templateMountSchema>,
): CloudCoreSandboxTemplateMount {
  return {
    externalId: mount.id,
    projectId: mount.contextAccountProjectId ?? null,
    sortOrder: mount.sortOrder,
    subdirectoryName: mount.subdirectoryName,
    checkoutRef: mount.checkoutRef ?? null,
    checkoutBranch: mount.checkoutBranch ?? null,
    checkoutDepth: mount.checkoutDepth ?? null,
    isEnabled: mount.isEnabled,
  };
}

export function parseCoreSandboxTemplateCommands(
  data: unknown,
): CloudWireParseResult<readonly CloudCoreSandboxTemplateCommand[]> {
  const parsed = templateCommandListSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: parsed.data.map(toTemplateCommand) };
}

export function parseCoreSandboxTemplateMount(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxTemplateMount> {
  const parsed = templateMountSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: toTemplateMount(parsed.data) };
}

export function parseCoreSandboxTemplateDetail(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxTemplateDetail> {
  const parsed = sandboxTemplateDetailSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const template = parsed.data;
  return {
    ok: true,
    value: {
      externalId: template.id,
      name: template.name,
      billingProfileId: template.contextAccountBillingProfileId ?? null,
      isEnabled: template.isEnabled,
      runtime: template.runtime ?? null,
      persistent: template.persistent,
      envPlaintext: template.envPlaintext ?? null,
      projects: template.projects.map((mount) => ({
        ...toTemplateMount(mount),
        setupCommands: mount.setupCommands.map(toTemplateCommand),
        teardownCommands: mount.teardownCommands.map(toTemplateCommand),
      })),
      files: template.files.map((file) => ({
        externalId: file.id,
        mountPath: file.mountPath,
        isEnabled: file.isEnabled,
      })),
    },
  };
}

export function parseCoreSandbox(
  data: unknown,
): CloudWireParseResult<CloudCoreSandbox> {
  const parsed = sandboxSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: {
      externalId: parsed.data.id,
      name: parsed.data.name,
      status: parsed.data.status,
    },
  };
}

export function parseCoreSandboxDetail(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxDetail> {
  const parsed = sandboxDetailSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const routes: CloudCoreSandboxRoute[] = [];
  for (const entry of parsed.data.routes ?? []) {
    const route = sandboxRouteSchema.safeParse(entry);
    if (route.success) routes.push(route.data);
  }
  return {
    ok: true,
    value: {
      externalId: parsed.data.id,
      status: parsed.data.status,
      ...(parsed.data.declaredPorts === undefined
        ? {}
        : { declaredPorts: parsed.data.declaredPorts }),
      routes,
      expiresAt: parsed.data.expiresAt ?? null,
      errorCode: parsed.data.errorCode ?? null,
      errorMessage: parsed.data.errorMessage ?? null,
      providerSessionId: parsed.data.providerSessionId ?? null,
      ...(parsed.data.vcpus == null ? {} : { vcpus: parsed.data.vcpus }),
      ...(parsed.data.memoryMb == null
        ? {}
        : { memoryMb: parsed.data.memoryMb }),
      projectMounts: (parsed.data.projectMounts ?? []).map((mount) => ({
        externalId: mount.externalId,
        ...(mount.mountPath == null ? {} : { mountPath: mount.mountPath }),
        ...(mount.setupPending == null
          ? {}
          : { setupPending: mount.setupPending }),
        ...(mount.setupRun == null ? {} : { setupRun: mount.setupRun }),
        ...(mount.setupLastRun == null
          ? {}
          : { setupLastRun: mount.setupLastRun }),
        ...(mount.commandResults == null
          ? {}
          : { commandResults: mount.commandResults }),
        status: mount.status,
        refreshPolicy: mount.refreshPolicy ?? null,
        errorCode: mount.errorCode ?? null,
        errorMessage: mount.errorMessage ?? null,
      })),
      ...(parsed.data.workspaceRuntime === undefined
        ? {}
        : { workspaceRuntime: parsed.data.workspaceRuntime }),
      ...(parsed.data.workspaceMigratedTo === undefined
        ? {}
        : { workspaceMigratedTo: parsed.data.workspaceMigratedTo }),
      ...(parsed.data.workspaceMigration === undefined
        ? {}
        : { workspaceMigration: parsed.data.workspaceMigration }),
    },
  };
}

export function parseCoreSandboxList(
  data: unknown,
): CloudWireParseResult<readonly CloudCoreSandbox[]> {
  const parsed = sandboxListSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: parsed.data.map((sandbox) => ({
      externalId: sandbox.id,
      name: sandbox.name,
      status: sandbox.status,
    })),
  };
}

export function parseCoreSandboxStopRequested(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxStopRequested> {
  const parsed = sandboxStopRequestedSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: { requested: true } };
}

export function parseCoreSandboxTeardown(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxTeardown> {
  const parsed = sandboxTeardownSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  if (parsed.data.status === 'SKIPPED') {
    return { ok: true, value: { status: 'SKIPPED' } };
  }
  return {
    ok: true,
    value: {
      status: 'STARTED',
      command: {
        id: parsed.data.command.id,
        status: parsed.data.command.status,
      },
    },
  };
}

export function parseCoreSandboxArchiveFence(
  data: unknown,
  expectedFenceId: string,
): CloudWireParseResult<CloudCoreSandboxArchiveFence> {
  const parsed = sandboxArchiveFenceSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  if (parsed.data.fenceId !== expectedFenceId) {
    return { ok: false, issue: 'fenceId: another fence' };
  }
  return {
    ok: true,
    value: {
      fenceId: parsed.data.fenceId,
      state: parsed.data.state,
      sandboxStatus: parsed.data.sandboxStatus,
      providerSessionId: parsed.data.providerSessionId,
      drainedProviderSessionId: parsed.data.drainedProviderSessionId,
      retryAfterMs: parsed.data.retryAfterMs,
    },
  };
}

export function parseCoreSandboxMembershipOperation(
  data: unknown,
  expected: { readonly sandboxId: string; readonly operationId?: string },
): CloudWireParseResult<CloudCoreSandboxMembershipOperation> {
  const parsed = sandboxMembershipOperationSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  if (parsed.data.sandboxId !== expected.sandboxId) {
    return { ok: false, issue: 'sandboxId: another sandbox' };
  }
  if (
    expected.operationId !== undefined &&
    parsed.data.id !== expected.operationId
  ) {
    return { ok: false, issue: 'id: another operation' };
  }
  const { id, sandboxId, state, additions, retryAfterMs, error } = parsed.data;
  return {
    ok: true,
    value: {
      id,
      sandboxId,
      state,
      additions: additions.map((addition) => ({ ...addition })),
      retryAfterMs,
      error: error === null ? null : { code: error.code },
    },
  };
}

export function parseCoreSandboxCommand(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxCommand> {
  const parsed = sandboxCommandSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: {
      id: parsed.data.id,
      status: parsed.data.status,
      exitCode: parsed.data.exitCode ?? null,
    },
  };
}

export function parseCoreGitStatus(
  data: unknown,
): CloudWireParseResult<CloudCoreGitStatus> {
  const parsed = gitStatusSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: {
      sandboxId: parsed.data.sandboxId,
      generation: parsed.data.generation,
      sampledAt: parsed.data.sampledAt,
      repositories: parsed.data.repositories.map(
        (repository): CloudCoreGitRepositoryStatus =>
          repository.state === 'OK'
            ? {
                state: 'OK',
                repoId: repository.repoId,
                branch: repository.branch,
                headSha: repository.headSha,
                upstream: repository.upstream,
                ahead: repository.ahead,
                behind: repository.behind,
                dirty: repository.dirty,
              }
            : {
                state: 'ERROR',
                repoId: repository.repoId,
                error: {
                  code: repository.error.code,
                  message: repository.error.message,
                },
              },
      ),
    },
  };
}

export function parseCoreGitChanges(
  data: unknown,
): CloudWireParseResult<CloudCoreGitChanges> {
  const parsed = gitChangesSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return {
    ok: true,
    value: {
      headSha: parsed.data.headSha,
      truncated: parsed.data.truncated,
      files: parsed.data.files.map((file) => ({
        filePath: file.filePath,
        status: file.status,
        insertions: file.insertions ?? null,
        deletions: file.deletions ?? null,
        binary: file.binary ?? false,
      })),
    },
  };
}

type GitSample = z.infer<z.ZodObject<typeof gitSampleSchema>>;

function gitSampleOf(sample: GitSample): Omit<CloudCoreGitChangeSet, 'files'> {
  return {
    generation: sample.generation ?? null,
    repoId: sample.repoId ?? null,
    scope: sample.scope ?? null,
    base: sample.base ?? null,
    headSha: sample.headSha,
    mergeBaseSha: sample.mergeBaseSha ?? null,
    truncated: sample.truncated,
  };
}

export function parseCoreGitChangeSet(
  data: unknown,
): CloudWireParseResult<CloudCoreGitChangeSet> {
  const parsed = gitChangesSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const { files, ...sample } = parsed.data;
  return {
    ok: true,
    value: {
      ...gitSampleOf(sample),
      files: files.map((file): CloudCoreGitChangeSetFile => ({
        filePath: file.filePath,
        status: file.status,
        previousPath: file.previousPath ?? null,
        staged: file.staged ?? null,
        insertions: file.insertions ?? null,
        deletions: file.deletions ?? null,
        binary: file.binary ?? false,
      })),
    },
  };
}

export function parseCoreGitDiff(
  data: unknown,
): CloudWireParseResult<CloudCoreGitDiff> {
  const parsed = gitDiffSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const { path, patch, binary, ...sample } = parsed.data;
  return { ok: true, value: { ...gitSampleOf(sample), path, patch, binary } };
}

function readGitOperationErrorDetails(
  details: unknown,
): CloudCoreGitOperationErrorDetails {
  if (
    typeof details !== 'object' ||
    details === null ||
    Array.isArray(details)
  ) {
    return {};
  }
  const kept: Partial<
    Record<(typeof CORE_GIT_OPERATION_ERROR_DETAIL_KEYS)[number], string>
  > = {};
  for (const key of CORE_GIT_OPERATION_ERROR_DETAIL_KEYS) {
    const value: unknown = Reflect.get(details, key);
    if (typeof value === 'string') kept[key] = value;
  }
  const raw: unknown = Reflect.get(details, 'reason');
  const reason = CORE_GIT_PUSH_REJECTION_REASONS.find((known) => known === raw);
  return reason === undefined ? kept : { ...kept, reason };
}

export function parseCoreGitOperation(
  data: unknown,
): CloudWireParseResult<CloudCoreGitOperation> {
  const parsed = gitOperationSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const operation = parsed.data;
  const result = operation.result ?? null;
  if ((operation.status === 'SUCCEEDED') !== (result !== null)) {
    return {
      ok: false,
      issue:
        operation.status === 'SUCCEEDED'
          ? 'a SUCCEEDED git operation carries no result'
          : 'a git operation that did not succeed carries a result',
    };
  }
  if (result !== null && result.type !== operation.type) {
    return {
      ok: false,
      issue: 'the git operation result type differs from the operation type',
    };
  }
  return {
    ok: true,
    value: {
      id: operation.id,
      type: operation.type,
      sandboxId: operation.sandboxId,
      repoId: operation.repoId,
      status: operation.status,
      result,
      error:
        operation.error === undefined || operation.error === null
          ? null
          : {
              code: operation.error.code,
              message: operation.error.message,
              details: readGitOperationErrorDetails(operation.error.details),
            },
    },
  };
}

export function parseWireFrame(event: string, data: unknown): CloudWireFrame {
  switch (event) {
    case 'message.start': {
      const parsed = startFrameSchema.safeParse(data);
      if (!parsed.success) {
        return { type: 'unparseable', event, issue: issueOf(parsed.error) };
      }
      const frame: {
        type: 'message.start';
        turnId?: string;
        taskId?: string;
        sourceKey?: string;
        role: 'assistant' | 'other';
      } = {
        type: 'message.start',
        role: parsed.data.role === 'assistant' ? 'assistant' : 'other',
      };
      if (parsed.data.turnId) frame.turnId = parsed.data.turnId;
      if (parsed.data.sourceKey) frame.sourceKey = parsed.data.sourceKey;
      if (parsed.data.taskId) frame.taskId = parsed.data.taskId;
      return frame;
    }

    case 'message.delta': {
      const parsed = deltaFrameSchema.safeParse(data);
      if (!parsed.success) {
        return { type: 'unparseable', event, issue: issueOf(parsed.error) };
      }
      const frame: {
        type: 'message.delta';
        taskId?: string;
        sourceKey?: string;
        textDelta: string;
      } = {
        type: 'message.delta',
        textDelta: parsed.data.textDelta ?? '',
      };
      if (parsed.data.sourceKey) frame.sourceKey = parsed.data.sourceKey;
      if (parsed.data.taskId) frame.taskId = parsed.data.taskId;
      return frame;
    }

    case 'message.finish': {
      const parsed = finishFrameSchema.safeParse(data);
      if (!parsed.success) {
        return { type: 'unparseable', event, issue: issueOf(parsed.error) };
      }
      const frame: {
        type: 'message.finish';
        taskId?: string;
        sourceKey?: string;
        model?: CloudCoreModelRef;
        usage?: CloudCoreUsage;
        costUsd?: number;
        finalText?: string;
        reasoningText?: string;
        finishReason?: string;
        messageId?: string;
        contentBlocks?: readonly CloudCoreAssistantContentBlock[];
      } = { type: 'message.finish' };
      if (parsed.data.sourceKey) frame.sourceKey = parsed.data.sourceKey;
      if (parsed.data.taskId) frame.taskId = parsed.data.taskId;
      if (parsed.data.finishReason)
        frame.finishReason = parsed.data.finishReason;
      const model = readModelRef(parsed.data.model);
      if (model) frame.model = model;
      const usage = readUsage(parsed.data.usage);
      if (usage) frame.usage = usage;
      const costUsd = readFinishCost(parsed.data.cost);
      if (costUsd !== undefined) frame.costUsd = costUsd;
      const finalText = parsed.data.finalMessage
        ? flattenContent(parsed.data.finalMessage.content)
        : '';
      if (finalText.length > 0) frame.finalText = finalText;
      const reasoningText = readReasoningText(parsed.data.thinking);
      if (reasoningText !== undefined) frame.reasoningText = reasoningText;
      if (frame.taskId !== undefined) {
        if (parsed.data.messageId) frame.messageId = parsed.data.messageId;
        const contentBlocks = parsed.data.finalMessage?.contentBlocks;
        if (contentBlocks !== undefined) frame.contentBlocks = contentBlocks;
      }
      return frame;
    }

    case 'artifact.created': {
      const parsed = parseCoreArtifact(data);
      if (!parsed.ok) {
        return { type: 'unparseable', event, issue: parsed.issue };
      }
      return { type: 'artifact.created', artifact: parsed.value };
    }

    case 'tool.call': {
      const parsed = toolFrameSchema.safeParse(data);
      if (!parsed.success) {
        return { type: 'unparseable', event, issue: issueOf(parsed.error) };
      }
      return { type: 'tool.call', call: toToolCall(parsed.data) };
    }

    case 'tool.result': {
      const parsed = toolFrameSchema.safeParse(data);
      if (!parsed.success) {
        return { type: 'unparseable', event, issue: issueOf(parsed.error) };
      }
      return { type: 'tool.result', result: toToolResult(parsed.data) };
    }

    case 'message.reasoning': {
      const parsed = reasoningFrameSchema.safeParse(data);
      if (!parsed.success) {
        return { type: 'unparseable', event, issue: issueOf(parsed.error) };
      }
      const frame: {
        type: 'message.reasoning';
        taskId?: string;
        sourceKey?: string;
        reasoningDelta: string;
      } = {
        type: 'message.reasoning',
        reasoningDelta: parsed.data.reasoningDelta ?? parsed.data.delta ?? '',
      };
      if (parsed.data.sourceKey) frame.sourceKey = parsed.data.sourceKey;
      if (parsed.data.taskId) frame.taskId = parsed.data.taskId;
      return frame;
    }

    case 'error': {
      const parsed = errorFrameSchema.safeParse(data);
      if (!parsed.success) {
        return { type: 'unparseable', event, issue: issueOf(parsed.error) };
      }
      const frame: { type: 'error'; errorCode?: string; message?: string } = {
        type: 'error',
      };
      if (parsed.data.errorCode != null)
        frame.errorCode = parsed.data.errorCode;
      const message = parsed.data.message ?? parsed.data.errorMessage;
      if (message != null) frame.message = message;
      return frame;
    }

    case 'harness.warning': {
      const parsed = harnessWarningSchema.safeParse(data);
      if (!parsed.success) {
        return { type: 'unparseable', event, issue: issueOf(parsed.error) };
      }
      return { type: 'harness.warning', ...toHarnessWarning(parsed.data) };
    }

    case 'harness.event': {
      const taskError = readAgentTaskError(data);
      if (taskError !== undefined) return { type: 'task.error', ...taskError };
      const harnessEvent = readHarnessEvent(data);
      return harnessEvent === undefined
        ? { type: 'ignored', event }
        : { type: 'harness.event', ...harnessEvent };
    }

    case 'task.upsert': {
      const task = isRecord(data) ? parseCoreAgentTask(data.task) : undefined;
      return task?.ok
        ? {
            type: 'task.upsert',
            task: task.value,
            ...(isRecord(data) &&
            typeof data.sourceKey === 'string' &&
            data.sourceKey.length > 0
              ? { sourceKey: data.sourceKey }
              : {}),
          }
        : { type: 'ignored', event };
    }

    default:
      return { type: 'ignored', event };
  }
}

export function cloudWireFrameTaskId(
  frame: CloudWireFrame,
): string | undefined {
  switch (frame.type) {
    case 'message.start':
    case 'message.delta':
    case 'message.reasoning':
    case 'message.finish':
      return frame.taskId;
    case 'tool.call':
      return frame.call.taskId;
    case 'tool.result':
      return frame.result.taskId;
    case 'task.error':
      return frame.taskId;
    default:
      return undefined;
  }
}

export function readWireTaskId(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const taskId = payload.taskId;
  return typeof taskId === 'string' && taskId.length > 0 ? taskId : undefined;
}

const workspaceFileSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1),
    origin: z.enum(['UPLOAD', 'GENERATED']),
    originAgentSessionId: z.string().uuid().nullable(),
    removedAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    contentPath: z.string(),
    version: z
      .object({
        id: z.string().uuid(),
        number: z.number().int().positive().safe(),
        sourceKind: z.enum(['ATTACHMENT', 'DELIVERABLE', 'UPLOAD']),
        createdByAgentSessionId: z.string().uuid().nullable(),
        filename: z.string().min(1),
        mediaType: z.string().min(1),
        size: z.number().int().nonnegative().safe(),
        contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
        createdAt: z.string().datetime(),
      })
      .strict(),
  })
  .strict();
const workspaceFilesRepairSchema = z
  .object({
    status: z.enum(['done', 'partial', 'failed']),
    nextCursor: z.string().nullable(),
    adoptedAttachments: z.number().int().nonnegative().safe(),
    adoptedDeliverables: z.number().int().nonnegative().safe(),
    skippedSessions: z.array(z.string().uuid()),
  })
  .strict();

export function parseCoreWorkspaceFile(
  data: unknown,
  expected: { accountId: string; workspaceId: string },
): CloudWireParseResult<CoreWorkspaceFileRef> {
  const parsed = workspaceFileSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const expectedPath = `/context-accounts/${encodeURIComponent(expected.accountId)}/workspaces/${encodeURIComponent(expected.workspaceId)}/files/${encodeURIComponent(parsed.data.id)}/content`;
  if (parsed.data.contentPath !== expectedPath)
    return {
      ok: false,
      issue: 'contentPath does not match the workspace file',
    };
  return { ok: true, value: parsed.data };
}
export function parseCoreWorkspaceFilesRepair(
  data: unknown,
): CloudWireParseResult<CoreWorkspaceFilesRepairResult> {
  const parsed = workspaceFilesRepairSchema.safeParse(data);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, issue: issueOf(parsed.error) };
}
export function parseCoreWorkspaceFilePage(
  data: unknown,
  expected: { accountId: string; workspaceId: string },
): CloudWireParseResult<CoreWorkspaceFilePage> {
  const parsed = z
    .object({
      items: z.array(z.unknown()),
      nextCursor: z.string().nullable(),
      repair: workspaceFilesRepairSchema,
    })
    .strict()
    .safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const items: CoreWorkspaceFileRef[] = [];
  for (const row of parsed.data.items) {
    const file = parseCoreWorkspaceFile(row, expected);
    if (!file.ok) return file;
    items.push(file.value);
  }
  return { ok: true, value: { ...parsed.data, items } };
}

function isQuerylessWebSocketUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') &&
      parsed.search === ''
    );
  } catch {
    return false;
  }
}

const sessionTerminalCredentialSchema = z.object({
  '@type': z.literal('context_account_sandbox_terminal_session'),
  url: z
    .string()
    .refine(isQuerylessWebSocketUrl, 'queryless ws(s) url required'),
  token: z.string().min(1),
  cwd: z.string().min(1),
});

export function parseCoreSessionTerminalSession(
  value: unknown,
): CloudWireParseResult<CloudSessionTerminalCredential> {
  const parsed = sessionTerminalCredentialSchema.safeParse(value);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const { url, token, cwd } = parsed.data;
  return { ok: true, value: { url, token, cwd } };
}

const sessionTerminalKeepaliveSchema = z.object({
  '@type': z.literal('context_account_sandbox_terminal_keepalive'),
  sandboxId: z.string(),
  sandboxKey: z.string(),
  sandboxStatus: z.string(),
  running: z.boolean(),
  honoured: z.boolean(),
  extended: z.boolean(),
  reason: z
    .enum([
      'CLIENT_IDLE',
      'SANDBOX_NOT_RUNNING',
      'SESSION_CAP_REACHED',
      'SESSION_ANCHOR_MISSING',
    ])
    .optional(),
  expiresAt: z.string().nullable(),
  sessionCapAt: z.string().nullable(),
  activityWindowMs: finiteNumberSchema,
});

const sessionTerminalSchema = z.object({
  '@type': z.literal('context_account_sandbox_terminal'),
  terminalId: z.string().min(1).max(512),
  epoch: z.string(),
  status: z.enum(['running', 'exited']),
  cols: z.number().int().min(1),
  rows: z.number().int().min(1),
  startOffset: z.number().int().min(0),
  endOffset: z.number().int().min(0),
  exit: z
    .object({
      code: z.number().int().nullable(),
      signal: z.string().nullable(),
    })
    .nullable(),
  createdAt: z.string(),
});

export type CoreSessionTerminal = Omit<
  z.output<typeof sessionTerminalSchema>,
  '@type'
>;

export function parseCoreSessionTerminal(
  value: unknown,
): CloudWireParseResult<CoreSessionTerminal> {
  const parsed = sessionTerminalSchema.safeParse(value);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const { '@type': _type, ...terminal } = parsed.data;
  return { ok: true, value: terminal };
}

export function parseCoreSessionTerminalCreated(
  value: unknown,
): CloudWireParseResult<CoreSessionTerminal> {
  return parseCoreSessionTerminal(
    typeof value === 'object' && value !== null
      ? Reflect.get(value, 'terminal')
      : undefined,
  );
}

const sessionTerminalAttachSchema = z.object({
  '@type': z.literal('context_account_sandbox_terminal_attach'),
  url: z
    .string()
    .refine(isQuerylessWebSocketUrl, 'queryless ws(s) url required'),
  protocol: z.string().min(1),
  token: z.string().min(1),
  epoch: z.string().min(1),
  expiresAt: z.string(),
});

export type CoreSessionTerminalAttach = Omit<
  z.output<typeof sessionTerminalAttachSchema>,
  '@type'
>;

export function parseCoreSessionTerminalAttach(
  value: unknown,
): CloudWireParseResult<CoreSessionTerminalAttach> {
  const parsed = z
    .object({ attach: sessionTerminalAttachSchema })
    .safeParse(value);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const { '@type': _type, ...attach } = parsed.data.attach;
  return { ok: true, value: attach };
}

export function parseCoreSessionTerminalList(
  value: unknown,
): CloudWireParseResult<CoreSessionTerminal[]> {
  const parsed = z.object({ terminals: z.array(z.unknown()) }).safeParse(value);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const terminals: CoreSessionTerminal[] = [];
  for (const item of parsed.data.terminals) {
    const terminal = parseCoreSessionTerminal(item);
    if (!terminal.ok) return terminal;
    terminals.push(terminal.value);
  }
  return { ok: true, value: terminals };
}

export function parseCoreSessionTerminalKeepalive(
  value: unknown,
): CloudWireParseResult<CloudSessionTerminalKeepaliveResult> {
  const parsed = sessionTerminalKeepaliveSchema.safeParse(value);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const { '@type': _type, reason, ...rest } = parsed.data;
  return {
    ok: true,
    value: { ...rest, ...(reason === undefined ? {} : { reason }) },
  };
}
