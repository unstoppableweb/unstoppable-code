import type {
  CoreWorkspaceFileRef,
  CoreWorkspaceFilesRepairResult,
  CoreWorkspaceFilePage,
} from '@/lib/agentic-core/types';
// ---------------------------------------------------------------------------
// The agentic-core wire boundary: every core payload is parsed HERE, once, into
// internal models the rest of the cloud surface can trust.
//
// Core's public contracts are loose in three ways that used to leak into every
// consumer: `write_artifact` payloads are model-authored free-form JSON (probed
// for filePath/filename/fileName and content/text/body/markdown at four call
// sites), `costUsd` is a decimal STRING that is null mid-turn, and SSE frames
// are untyped JSON. Each probe was a place a core change could go unnoticed.
// This module owns all of it; downstream code sees only the models below.
//
// Two rules hold it together:
//   1. Browser-safe: zod and types only. It is imported by the SSE mapper the
//      browser runs, so no server modules and no logger — a parse result CARRIES
//      the information (`issue`, `cost.raw`, `unparseable`) and the caller logs.
//   2. Total: malformed data never throws past the boundary. Every parse returns
//      a discriminated result; `parseWireFrame` cannot fail at all, because a
//      frame the browser cannot read must still be classified rather than
//      silently dropped.
// ---------------------------------------------------------------------------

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

/**
 * What a message means for billing. `pending` is the load-bearing one: core
 * prices an assistant message when its turn finishes, so an ABSENT cost is "not
 * yet", never "free". `invalid` carries the raw value so the caller can log the
 * exact thing core sent — a serialization change is invisible otherwise.
 */
export type CloudCoreCost =
  | { readonly kind: 'billable'; readonly costUsd: string }
  | { readonly kind: 'zero' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'invalid'; readonly raw: unknown };

/** Ordered assistant output persisted by agentic-core for exact reloads. */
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
  /** Agent task this message row belongs to; absent for the root transcript (REG-3068). */
  readonly taskId?: string;
  readonly id: string;
  readonly clientRequestId?: string;
  /** Core's durable 1-based message sequence, when present on the wire. */
  readonly sequence?: number;
  readonly role: 'USER' | 'ASSISTANT' | 'SYSTEM' | 'TOOL';
  /** Flattened content: a plain string, or the message's text parts joined. */
  readonly text: string;
  /** Present only for rows persisted after agentic-core REG-2887. */
  readonly contentBlocks?: readonly CloudCoreAssistantContentBlock[];
  readonly cost: CloudCoreCost;
  /** Model that produced this message, when core reported one. */
  readonly model?: CloudCoreModelRef;
  /**
   * Token usage core persisted for this assistant message (REG-2943). The
   * reload evidence for the composer's context meter: cumulative counters sum
   * across rows, and the latest row's `contextTokens` is the current fill.
   */
  readonly usage?: CloudCoreUsage;
  /** True when the cowork LLM proxy already wrote the authoritative ledger debit. */
  readonly costBilledViaLlmProxy: boolean;
  readonly createdAtMs: number;
  readonly artifacts: readonly CloudCoreArtifact[];
  readonly attachments?: readonly RemoteControlChatMessageAttachment[];
  /**
   * Set on a user message a fired watcher delivered, from the hidden event
   * item Canopy stored with it (`cloud-hidden-context.ts`), never from text.
   */
  readonly watcherFired?: ChatWatcherFiredInfo;
  /**
   * The agent that sent a user message for the owner, from the sender Canopy
   * stored with it in Core or its MCP provenance row (REG-3118).
   */
  readonly agentSent?: AgentSentInfo;
  /**
   * Core's per-turn namespace for this message. The JOIN KEY for reload
   * parity: durable `tool.call`/`tool.result` rows carry the same `sourceKey`
   * their turn's assistant message was written with, and that is the only
   * evidence tying a persisted tool event to the bubble it belongs under.
   */
  readonly sourceKey?: string;
  /**
   * Summarized reasoning core persisted for this turn (its `thinking` column,
   * `{reasoningTextAvailable, reasoningText?}`). This is the RELOAD evidence
   * for reasoning: `message.reasoning` deltas are live-only, so without this a
   * reload would show a turn's tools but silently lose its thinking block.
   * Absent when core declared none — never the empty string.
   */
  readonly reasoningText?: string;
}

/**
 * One tool invocation, resolved for display.
 *
 * `toolCallId` is optional because core's own contract makes it so: an id-less
 * row is delivered verbatim and NEVER keyed (keying them would collapse every
 * id-less call onto one key and drop all but the first). Consumers must treat
 * an absent id as "cannot correlate", not as a shared identity.
 */
export interface CloudCoreToolCall {
  readonly agentTask?: CloudAgentTask;
  /**
   * Every task a multi-receiver Codex spawn created, gathered by the history
   * read. Singleton and Claude spawns carry `agentTask` alone.
   */
  readonly agentTasks?: readonly CloudAgentTask[];
  /** Agent task the frame belongs to; absent for the root agent (REG-3067). */
  readonly taskId?: string;
  readonly agentSpawn?: CloudAgentSpawn;
  readonly toolCallId?: string;
  readonly toolName: string;
  /**
   * Display-ready arguments. Core's `args` is free-form (a string, an object,
   * or core's own `… [truncated]` clamp), and the shared part renderers read
   * `data.input` as a STRING on one surface, so the resolution happens here
   * rather than at each render site.
   */
  readonly input: string;
  /** Present on durable rows (the reload join key); absent on live frames. */
  readonly sourceKey?: string;
  /** Codex collaboration metadata, read once from the call's arguments. */
  readonly codexCollab?: CloudCodexCollab;
}

/** The Codex collaboration tools, as the runner names them. */
export const CLOUD_CODEX_COLLAB_TOOLS = [
  'spawnAgent',
  'wait',
  'sendInput',
  'resumeAgent',
  'closeAgent',
] as const;
export type CloudCodexCollabTool = (typeof CLOUD_CODEX_COLLAB_TOOLS)[number];

/**
 * One Codex collaboration call or result (REG-3075), normalized from the
 * runner's `tool.call.args` / `tool.result.result` JSON. Receiver thread ids
 * are native tree identities; receiver task ids are Core routing identities,
 * and the two are never interchanged.
 */
export interface CloudCodexCollab {
  /** Absent on a result that arrived without its tool name. */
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

/**
 * One tool event in a session's history, in the order core recorded it.
 * The unit both the live stream and the reload projection fold into parts.
 */
export type CloudCoreToolActivity =
  | { readonly kind: 'call'; readonly call: CloudCoreToolCall }
  | { readonly kind: 'result'; readonly result: CloudCoreToolResult };

/** One tool outcome, resolved for display. See {@link CloudCoreToolCall}. */
export interface CloudCoreToolResult {
  /** See {@link CloudCoreToolCall.taskId}. */
  readonly taskId?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly output: string;
  /**
   * Whether core reported the tool as failed. The harness wraps a failure as
   * `result: {isError: true, errorText}` before clamping, so the flag and the
   * message both come out of the payload rather than out of a status field.
   */
  readonly isError: boolean;
  readonly sourceKey?: string;
  /** See {@link CloudCoreToolCall.codexCollab}. */
  readonly codexCollab?: CloudCodexCollab;
}

/**
 * One durable CLIENT-visible session event row
 * (`GET agent-sessions/:id/events`). Unlike an SSE frame this carries core's
 * own `occurredAt`, which is why hydration reads this endpoint instead of
 * replaying the stream: an SSE frame has no source timestamp at all, and
 * browser arrival time is not one.
 */
export interface CloudCoreSessionEvent {
  /** See {@link CloudCoreToolCall.taskId}. */
  readonly taskId?: string;
  readonly seq: string;
  readonly type: string;
  readonly payload: unknown;
  /**
   * Core's observation time, epoch ms. ABSENT when core sent none or sent one
   * that will not parse — never substituted, since a browser's arrival time is
   * not when the tool ran, and this feed is read precisely because it is the
   * one that knows.
   */
  readonly occurredAtMs?: number;
}

/**
 * The notice a transcript shows where a worktree rebuild moved the chat onto
 * a fresh session (REG-3022 C3): the agent's runtime context did not carry
 * over. Shared by the v1 transcript (a harness warning) and v2 (a row).
 */
export const CLOUD_WORKTREE_SESSION_REBUILT_NOTICE =
  "This worktree was rebuilt. The agent starts fresh from here and can't see the messages above.";

/**
 * The notice a transcript shows when a session's notices failed to load (a
 * transient event-log read).
 */
export const CLOUD_HISTORY_UNAVAILABLE_NOTICE =
  "Couldn't load session notices. Previous project files may be unavailable after continuation. Reload to try again.";

/**
 * The notice before the oldest message a chat can still show when its
 * session chain was cut at its bound (REG-3022 C3).
 */
export const CLOUD_HISTORY_TRUNCATED_NOTICE =
  "Older messages in this chat aren't available.";

/**
 * The notice after an earlier session's messages whose tool details failed
 * to load (REG-3022 C3): a reload reads them again.
 */
export const CLOUD_HISTORY_TOOLS_UNAVAILABLE_NOTICE =
  "Couldn't load tool details from before this worktree was rebuilt. Reload to try again.";

/** A non-fatal client-visible warning emitted by an agent harness. */
export interface CloudHarnessWarning {
  readonly warningCode: string;
  readonly warningMessage?: string;
  readonly warnings?: readonly string[];
  readonly filenames?: readonly string[];
  /** The execution the warning concerns, when Core names one. */
  readonly sourceKey?: string;
}

/** The model a turn ran on, as core's snapshot names it. */
export interface CloudCoreModelRef {
  readonly id: string;
  readonly label?: string;
  /** Declared context window in tokens, when the snapshot carries one. */
  readonly contextWindow?: number;
}

/**
 * Token usage for one turn, flattened from core's nested AI-SDK shape. Every
 * field is optional and non-negative; a harness reports what it knows.
 * `contextTokens` is the last API call's input + cache read + cache write —
 * the current context size — and is absent for Codex.
 */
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

/**
 * A client-visible harness lifecycle event (`harness.event`). Only the kinds
 * the chat surface renders are modelled; every other kind is classified as
 * `ignored` by the frame parser and skipped by the durable reader, so a new
 * harness event can never fail a turn.
 */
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

/**
 * A failure inside an agent task (REG-3095): Core's CLIENT `harness.event`
 * of kind `task_error`, the child counterpart of a root `error` frame. It
 * never fails the root turn.
 */
export interface CloudAgentTaskError {
  readonly taskId: string;
  /** The task stream key, `<turnSourceKey>:task:<taskId>`. */
  readonly sourceKey?: string;
  readonly errorCode?: string;
  readonly message: string;
  /** Core's time for a durable error; a live frame carries none. */
  readonly occurredAtMs?: number;
}

/**
 * Structured view of an agent-spawning tool call's arguments (Claude `Agent`
 * or `Task`, Codex `spawn_agent`). Derived here so no consumer re-parses the
 * display `input` string. Present only when the call is a spawn tool and its
 * arguments could be read as an object.
 */
export interface CloudAgentSpawn {
  readonly subagentType: string | null;
  readonly description: string | null;
  readonly prompt: string | null;
  readonly runInBackground: boolean;
  readonly model: string | null;
}

/**
 * One agent task (a subagent or a background shell), read from Agentic Core's
 * `AgentTaskRef` (REG-3067); the shared row shape (CAN-5976).
 */
export type CloudAgentTask = AgentTaskRow;

/**
 * Core's atomic one-message transcript projection used to prove a terminal
 * tail before retiring an archived chat from usage reconciliation.
 */
export interface CloudCoreTerminalTranscriptTail {
  readonly messages: readonly CloudCoreMessage[];
  readonly terminalStable: boolean;
  /** Core's immutable numeric message-sequence watermark, not a message id. */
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
  /** THE resolution of the free-form payload's name and content keys. */
  readonly file: { readonly name: string; readonly content?: string };
  /**
   * The payload verbatim, for the one thing the boundary cannot decide: an
   * artifact whose payload holds no content-ish key at all is rendered as raw
   * JSON by the Files tab. Consumers may serialize this; they must not probe it
   * for a name or a body — that resolution is `file`, and only `file`.
   */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** One of a context account's billing profiles, as the account saga reads it. */
export interface CloudCoreBillingProfile {
  readonly externalId: string;
  readonly name: string;
}

/**
 * One of a context account's sandbox templates — the recipe every workspace
 * sandbox is cut from. Read by name, so `name` is as load-bearing as the id.
 */
export interface CloudCoreSandboxTemplate {
  readonly externalId: string;
  readonly name: string;
}

/**
 * One repository a GitHub project source's installation lets Core create
 * projects from (`GET .../project-sources/{source}/github/repositories`).
 *
 * TWO identifiers that must never be confused: `externalId` is Core's own UUID
 * (the wire `id`, `GithubAppInstallationRepository.externalId`) and the ONLY
 * value the create-project route accepts; `githubRepositoryId` is GitHub's
 * numeric id as a decimal string, the stable identity to match against.
 */
export interface CloudCoreProjectSourceRepository {
  readonly externalId: string;
  readonly githubRepositoryId: string;
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly private: boolean;
  readonly defaultBranch: string | null;
  /**
   * Core's access status as read (`ACTIVE` or `REMOVED` today). Only
   * `ACTIVE` is usable; any other value, including one Core adds later, is
   * not, and never fails the listing.
   */
  readonly accessStatus: string;
}

/**
 * A Core context-account project, as the repository-backed create returns it
 * (the same bare DTO for a 201 create and a 200 existing project).
 * `externalServiceSourceId` is the repository `fullName` Core keyed the project
 * on, so it can be stale after a GitHub rename; `githubRepositoryId` is the
 * stable id Core recorded in `nonSensitiveConfig`, or `null` when Core holds
 * none that is a canonical GitHub id (an identity check must then fail closed).
 */
export interface CloudCoreProject {
  readonly externalId: string;
  readonly projectSourceId: string;
  readonly projectSourceType: string;
  readonly externalServiceSourceId: string;
  readonly name: string | null;
  readonly githubRepositoryId: string | null;
}

/**
 * One setup or teardown command row Core stored on a template mount. `cwd` and
 * `timeoutMs` are `null` when Core stored none (absent `cwd` means the mount
 * root); `sortOrder` is Core's stored order (array index unless stated).
 */
export interface CloudCoreSandboxTemplateCommand {
  readonly externalId: string;
  readonly sortOrder: number;
  readonly command: string;
  readonly cwd: string | null;
  readonly timeoutMs: number | null;
  readonly continueOnError: boolean;
}

/**
 * A template mount: one project checked out at `/vercel/sandbox/<subdirectoryName>`
 * (Core's `templateProjectDto`). `projectId` is the Core project id, `null` when
 * Core's row carried none, which a caller must refuse rather than adopt.
 */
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

/** A mount as the template detail read returns it: with both command lists. */
export interface CloudCoreSandboxTemplateMountDetail extends CloudCoreSandboxTemplateMount {
  readonly setupCommands: readonly CloudCoreSandboxTemplateCommand[];
  readonly teardownCommands: readonly CloudCoreSandboxTemplateCommand[];
}

/** A file mounted into every sandbox cut from the template. */
export interface CloudCoreSandboxTemplateFile {
  readonly externalId: string;
  readonly mountPath: string;
  readonly isEnabled: boolean;
}

/**
 * One sandbox template read by id (`GET .../sandbox-templates/{id}`): the only
 * Core read that carries every mount's command lists, so it is what an adopted
 * template is validated against. `envPlaintext` values stay `unknown` because
 * Core does not constrain them to strings. The account scope is the route's:
 * Core answers a template from another account with a 404, never a row.
 */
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

/**
 * A context-account sandbox, as the workspace bind reads it back from a create.
 * `status` is carried for logging only: the create is answered 202 with the row
 * already persisted, so the id is usable long before the sandbox materializes.
 */
export interface CloudCoreSandbox {
  readonly externalId: string;
  readonly name: string;
  readonly status: string;
}

/** One forwarded route on a live sandbox session (REG-2860 contract §3). */
export interface CloudCoreSandboxRoute {
  readonly port: number;
  readonly url: string;
}

/**
 * A sandbox as the host-mode routes read projects it (REG-2860): the live
 * session's forwarded routes plus enough lifecycle to label them. Core reports
 * `routes` only while a sandbox session is live, so a stopped sandbox parses
 * to an empty list rather than an error; `expiresAt` is the current session's
 * deadline when Core states one.
 */
export interface CloudCoreSandboxDetail {
  readonly externalId: string;
  readonly status: string;
  /** Core's persisted port declaration, absent on older Core deployments. */
  readonly declaredPorts?: readonly number[];
  readonly routes: readonly CloudCoreSandboxRoute[];
  readonly expiresAt: string | null;
  readonly workspaceRuntime?: 'SHARED_AGENT';
  readonly workspaceMigratedTo?: string;
  readonly workspaceMigration?: WorkspaceMigrationProof;
  /**
   * Why the sandbox is `FAILED`, as Core states it (only while `FAILED`; a lost
   * VM is `SANDBOX_RECOVERY_NEEDED`, sticky). `null` when Core states none,
   * which includes every body from before worktree sandboxes.
   */
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  /**
   * The provider generation Core last verified. A changed value alone is not a
   * lost VM (a snapshot restore changes it); it is the pin a git mutation's
   * `expectedGeneration` compares.
   */
  readonly providerSessionId: string | null;
  /** Checkout/setup state per mount; `[]` for a body that states none. */
  readonly projectMounts: readonly CloudCoreSandboxProjectMount[];
  /** The sandbox's vCPUs and memory, when Core states them. */
  readonly vcpus?: number;
  readonly memoryMb?: number;
}

/**
 * One project mount of a sandbox, reduced to what readiness decisions read:
 * `status` (`READY`, `FAILED`, ...) and the mount's own failure
 * (`SANDBOX_CHECKOUT_MISSING`, `SANDBOX_SETUP_COMMAND_FAILED`,
 * `SANDBOX_PROJECT_SETUP_FAILED`, with the message tail). `externalId` is the
 * sandbox's own mount id, the one the git routes call `repoId`: Core resolves
 * a git `repoId` against it, never against the template project id a
 * checkout override names. `refreshPolicy` is `USER_OWNED` for a mount a
 * checkout override created (the mounts git operates on) and `TEMPLATE` for
 * one refreshed from its template; `null` when the body states none.
 */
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
  /** Prior confirmed outcome for display, never a current invocation receipt. */
  readonly setupLastRun?: CloudCoreProjectSetupRun | null;
  readonly setupPending?: { readonly command: string } | null;
  readonly externalId: string;
  /** `/vercel/sandbox/<subdirectory>`; absent on older Core. */
  readonly mountPath?: string;
  readonly status: string;
  readonly refreshPolicy: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

/**
 * The project mount of the repository checked out at `subdirectoryName`
 * (REG-3023): the one whose `mountPath` is `/vercel/sandbox/<subdirectoryName>`.
 * Null when none or several match, or Core states no `mountPath`.
 */
export function mountForRepository(
  detail: Pick<CloudCoreSandboxDetail, 'projectMounts'>,
  subdirectoryName: string,
): CloudCoreSandboxProjectMount | null {
  return mountAtPath(detail, repositoryMountPath(subdirectoryName));
}

/** Where Core checks out the repository at `subdirectoryName`. */
export function repositoryMountPath(subdirectoryName: string): string {
  return `/vercel/sandbox/${subdirectoryName}`;
}

/** The one project mount at exactly `mountPath`; null when none or several. */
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

/** Setup executes as a generation-pinned command after checkout readiness. */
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
  /** Terminal status is not proof that a deferred child was stopped. */
  readonly terminationConfirmed: boolean;
  /** A deterministic refusal before any child or concurrency lease existed. */
  readonly startError?: {
    readonly code: string;
    readonly message: string;
  };
}

/**
 * A sandbox command's lifecycle status, exactly Core's enum. `STARTING` is a
 * real in-flight state (a command is claimed `STARTING` before it runs), so a
 * poller treats `QUEUED`, `STARTING` and `RUNNING` as not yet settled.
 */
export type CloudCoreSandboxCommandStatus =
  | 'QUEUED'
  | 'STARTING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT';

/** What a sandbox command poll reads: identity, status and the exit code. */
export interface CloudCoreSandboxCommand {
  readonly id: string;
  readonly status: CloudCoreSandboxCommandStatus;
  /** `null` until the command exits (and for a cancel or timeout). */
  readonly exitCode: number | null;
}

/**
 * Core's answer to a sandbox teardown. `SKIPPED` means no mount declares
 * teardown commands, so nothing ran; `STARTED` carries the command to poll
 * (`GET sandboxes/:id/commands/:commandId`).
 */
export type CloudCoreSandboxTeardown =
  | { readonly status: 'SKIPPED' }
  | {
      readonly status: 'STARTED';
      readonly command: { readonly id: string; readonly status: string };
    };

/** Core's acknowledgement that a sandbox stop was accepted. */
export interface CloudCoreSandboxStopRequested {
  readonly requested: true;
}

/**
 * A sandbox's archive fence (REG-3022). `DRAINING` while Core stops the
 * sandbox to end every writer; `HELD` once it is stopped. Only a call
 * carrying the fence id may wake it again, on a new provider generation.
 */
export interface CloudCoreSandboxArchiveFence {
  readonly fenceId: string;
  readonly state: 'DRAINING' | 'HELD';
  readonly sandboxStatus: string;
  /** The current provider generation; `null` while the sandbox is stopped. */
  readonly providerSessionId: string | null;
  /** The generation the drain stopped. */
  readonly drainedProviderSessionId: string | null;
  /** When to ask again while `DRAINING`. */
  readonly retryAfterMs: number | null;
}

/** Core's membership operation states (Add repository, Task 4). */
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

/**
 * One fenced sandbox membership operation as Web reads it
 * (`…/sandboxes/:id/membership-operations/:opId`). Core never returns the
 * decision digests, the fence id or lease ids; the error message is dropped
 * at this boundary so it can never reach a response.
 */
export interface CloudCoreSandboxMembershipOperation {
  readonly id: string;
  readonly sandboxId: string;
  readonly state: CloudCoreSandboxMembershipState;
  readonly additions: readonly {
    /** Pre-generated; the project-mount id once finalized. */
    readonly mountId: string;
    readonly projectId: string;
    readonly mountPath: string;
    readonly checkoutBranch: string;
    /** Set once verified. */
    readonly headSha: string | null;
  }[];
  readonly retryAfterMs: number | null;
  readonly error: { readonly code: string } | null;
}

/**
 * One repository of a session's worktree sandbox, sampled by `git/status`. One
 * broken mount is an `ERROR` entry and never fails the read.
 */
export type CloudCoreGitRepositoryStatus =
  | {
      readonly state: 'OK';
      /**
       * The sandbox mount's `externalId` (`projectMounts[].externalId`; Web
       * stores it as `coreRepoId`), never the template project id.
       */
      readonly repoId: string;
      /** `null` when HEAD is detached. */
      readonly branch: string | null;
      /** `null` when HEAD is unborn. */
      readonly headSha: string | null;
      readonly upstream: string | null;
      /** Against the local remote-tracking ref; `null` without an upstream. */
      readonly ahead: number | null;
      readonly behind: number | null;
      /** True when any staged, unstaged or untracked entry exists. */
      readonly dirty: boolean;
    }
  | {
      readonly state: 'ERROR';
      readonly repoId: string;
      readonly error: { readonly code: string; readonly message: string };
    };

/** `git/status` of a session's worktree sandbox: a best-effort sample. */
export interface CloudCoreGitStatus {
  readonly sandboxId: string;
  /** The `providerSessionId` Core verified when it sampled. */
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
  /** `null` for a binary file and for truncated output. */
  readonly insertions: number | null;
  readonly deletions: number | null;
  readonly binary: boolean;
}

/** `git/changes` of one repository: the files sampled against `headSha`. */
export interface CloudCoreGitChanges {
  readonly headSha: string;
  readonly truncated: boolean;
  readonly files: readonly CloudCoreGitChangedFile[];
}

/** Which range a git changes or diff read covers (agentic-core `scope`). */
export type CloudCoreGitScope = 'uncommitted' | 'committed' | 'combined';

/** One changed file with every field Core reports for it. */
export interface CloudCoreGitChangeSetFile extends CloudCoreGitChangedFile {
  /** The rename or copy source; `null` otherwise. */
  readonly previousPath: string | null;
  /** `null` when Core omitted it (committed samples and truncated output). */
  readonly staged: boolean | null;
}

/**
 * `git/changes` of one repository with the sample's identity and range.
 * Fields an older Core omits read as `null` (unknown), never as a default.
 */
export interface CloudCoreGitChangeSet {
  /** The sandbox `providerSessionId` the sample was taken on. */
  readonly generation: string | null;
  readonly repoId: string | null;
  readonly scope: CloudCoreGitScope | null;
  /** The branch the range was resolved against; `null` for `uncommitted`. */
  readonly base: string | null;
  readonly headSha: string;
  readonly mergeBaseSha: string | null;
  /** The listing hit Core's 2,000,000-byte bound: files are missing. */
  readonly truncated: boolean;
  readonly files: readonly CloudCoreGitChangeSetFile[];
}

/** `git/diff` of one path: the patch, cut at 1,048,576 bytes when `truncated`. */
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

/** The mutations the session git facade issues, and so the types it reads back. */
export type CloudCoreGitOperationType =
  | 'CHECKPOINT'
  | 'RESTORE_CHECKPOINT'
  | 'BRANCH_RENAME'
  | 'COMMIT'
  | 'PUSH'
  | 'PULL'
  | 'FETCH';

/**
 * A git operation's lifecycle status. `QUEUED`, `STARTING` and `RUNNING` are not
 * settled: the HTTP response ending is never evidence of failure, so the caller
 * polls to a terminal one.
 */
export type CloudCoreGitOperationStatus =
  | 'QUEUED'
  | 'STARTING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT';

/** `CHECKPOINT` and `RESTORE_CHECKPOINT` report the same checkpoint fields. */
interface CloudCoreGitCheckpointFields {
  readonly checkpointSha: string;
  readonly ref: string;
  readonly headSha: string;
  /** `null` when the checkpointed HEAD is detached. */
  readonly branch: string | null;
}

/** A succeeded operation's result, discriminated by `type`. */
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

/**
 * The only `error.details` keys read off the wire. Core keeps a few more
 * (`upstream_sha`, `where`); a caller that needs one adds it here, so nothing
 * unreviewed (remote output, paths) rides along on an operation error.
 */
const CORE_GIT_OPERATION_ERROR_DETAIL_KEYS = [
  'remote_sha',
  'actual_checkpoint',
  'actual_head',
  'actual_branch',
] as const;

/**
 * Why the remote refused a push (`details.reason` of `GIT_PUSH_REJECTED` and
 * `GIT_CHECKPOINT_PUSH_REJECTED`). A Core without it, or a value outside this
 * list, reads as no reason.
 */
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

/**
 * A failed operation's error. `code` is a Core `GitOperationErrorCode` (or a
 * lease/lifecycle code stored on the receipt); it stays a string so a code Core
 * adds later is classified by the caller instead of failing the read.
 */
export interface CloudCoreGitOperationError {
  readonly code: string;
  readonly message: string;
  readonly details: CloudCoreGitOperationErrorDetails;
}

/** `agent_session_git_operation`: the receipt of one git mutation. */
export interface CloudCoreGitOperation {
  readonly id: string;
  readonly type: CloudCoreGitOperationType;
  readonly sandboxId: string;
  /** The mount `externalId` the operation ran against. */
  readonly repoId: string;
  readonly status: CloudCoreGitOperationStatus;
  /** Present exactly when `status` is `SUCCEEDED`. */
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

/** One cumulative sandbox-usage row from Core's billing endpoint. */
export interface CloudCoreSandboxUsage {
  readonly coreSandboxId: string;
  readonly status: string;
  readonly billingGenerationId: string | null;
  readonly usageStatus: CloudCoreSandboxUsageStatus;
  readonly activeCpuUsageMs: bigint | null;
  readonly runningDurationMs: bigint | null;
  readonly networkIngressBytes: bigint | null;
  readonly networkEgressBytes: bigint | null;
  /** Original decimal string; settlement performs exact Decimal validation. */
  readonly costUsd: string | null;
}

/** A session as the straggler reconciler and chat bootstrap read it. */
export interface CloudCoreSessionDetail {
  readonly id: string;
  readonly status: string;
  /** Core serializes this only for persisted conversation v2 sessions. */
  readonly protocolVersion?: 2;
  /** Core's current assistant source key, exposed verbatim as the turn id. */
  readonly activeTurnId?: string;
  /**
   * How many messages the session's embedded transcript holds (Core's
   * session read carries it); absent when the body carries none. Every
   * accepted message, a v2 turn's user message included, is one.
   */
  readonly messageCount?: number;
  /** The workflow run Core bound; absent when the body states none. */
  readonly workflowRunId?: string | null;
}

const CONVERSATION_TURN_SOURCE_KEY = /^conversation-turn:(.+):generation:\d+$/u;

/**
 * The conversation turn an `activeTurnId` names. A conversation v2 session
 * reports its run source key, `conversation-turn:<turnId>:generation:<n>`;
 * other sessions report the turn id itself.
 */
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
  /** Absent from a Core that predates it (agentic-core #457). */
  readonly createdAt?: string;
}

/** One durable file exported from a cowork session. */
export interface CloudCoreDeliverable {
  readonly deliverableId: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly contentSha256: string;
  readonly createdAt: string;
  readonly contentPath: string;
}

/**
 * Core's `POST agent-sessions/:id/cancel` reply. Core answers 409
 * AGENT_SESSION_BUSY when it could not take the session terminal, so a 2xx here
 * always carries a terminal `status` — which is the only field this surface
 * reads, to log what the turn actually settled as.
 */
export interface CloudCoreSessionCancellation {
  readonly agentSessionId: string;
  readonly status: string;
}

/** One SSE frame, already classified. `ignored`/`unparseable` are frames too. */
export type CloudWireFrame =
  | {
      readonly type: 'message.start';
      readonly turnId?: string;
      /** See {@link CloudCoreToolCall.taskId}. */
      readonly taskId?: string;
      readonly sourceKey?: string;
      readonly role: 'assistant' | 'other';
    }
  | {
      readonly type: 'message.delta';
      /** See {@link CloudCoreToolCall.taskId}. */
      readonly taskId?: string;
      readonly sourceKey?: string;
      readonly textDelta: string;
    }
  | {
      readonly type: 'message.finish';
      /** See {@link CloudCoreToolCall.taskId}. */
      readonly taskId?: string;
      readonly sourceKey?: string;
      readonly model?: CloudCoreModelRef;
      /** The turn's token usage, when the harness reported it. */
      readonly usage?: CloudCoreUsage;
      /** The turn's cost in USD, present only when core priced it. */
      readonly costUsd?: number;
      /**
       * The turn's authoritative assistant text, flattened from core's
       * `finalMessage`. Present only when core sent a non-empty one; absent
       * means "no terminal text", not "empty text", so a consumer keeps what it
       * accumulated from deltas rather than blanking the bubble.
       */
      readonly finalText?: string;
      /**
       * The turn's completed reasoning summary, read from core's terminal
       * `thinking` object. A harness that emits no `message.reasoning` deltas
       * (staging session `6e3b2f80`: six finished turns, zero reasoning
       * frames) delivers its whole summary here, so this is the only live
       * evidence a thinking block has. Absent means NO USABLE SUMMARY — core
       * declared none, sent none, or sent one this boundary could not read.
       */
      readonly reasoningText?: string;
      /** Core's terminal disposition, including interrupted/cancelled turns. */
      readonly finishReason?: string;
      /**
       * A task message (REG-3095): the stored row's id and its ordered
       * blocks. Read only on frames with a `taskId`.
       */
      readonly messageId?: string;
      readonly contentBlocks?: readonly CloudCoreAssistantContentBlock[];
    }
  | { readonly type: 'artifact.created'; readonly artifact: CloudCoreArtifact }
  | { readonly type: 'tool.call'; readonly call: CloudCoreToolCall }
  | { readonly type: 'tool.result'; readonly result: CloudCoreToolResult }
  | {
      readonly type: 'message.reasoning';
      /** See {@link CloudCoreToolCall.taskId}. */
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

/** Dedupe/display stand-in for a frame core sent without a tool call id. */
const UNKNOWN_TOOL_CALL_ID = 'unknown';

/** Payload keys a model may have used for the artifact's path, in priority order. */
const FILE_NAME_KEYS = ['filePath', 'filename', 'fileName'] as const;

/** Payload keys a model may have used for the artifact's body, in priority order. */
const CONTENT_KEYS = ['content', 'text', 'body', 'markdown'] as const;

/** Last-resort naming keys before the artifact is named after its tool call. */
const TITLE_KEYS = ['title', 'name'] as const;

const payloadSchema = z.record(z.string(), z.unknown());

const artifactSchema = z.object({
  id: z.string().optional().catch(undefined),
  toolCallId: z.string().catch(UNKNOWN_TOOL_CALL_ID),
  artifactIndex: z.number().catch(0),
  kind: z.string().catch('artifact'),
  label: z.string().optional().catch(undefined),
  storageKind: z.string().catch('inline'),
  // Core serializes byte sizes as strings (e.g. "139").
  sizeBytes: z.union([z.string(), z.number()]).optional().catch(undefined),
  payload: payloadSchema.optional().catch(undefined),
});

/**
 * The model a turn ran on, as core reports it.
 *
 * Core's `model` is a JSON snapshot (`{id, name, ...}`); this boundary used to
 * declare it as a string, so every value failed the schema and was dropped.
 * The id is what the picker needs, so read it out of either shape and keep
 * the display name when there is one.
 */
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

/** A usable token figure: a finite, non-negative number; anything else is absent. */
function readTokenCount(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

const tokenCountSchema = z.number().nullish().catch(null);

/**
 * Core's per-turn usage in its AI-SDK nesting. Every leaf is tolerant and the
 * whole object is too, so a malformed usage reads as ABSENT: usage is display
 * metadata and must never turn an otherwise valid finish into a failed turn.
 */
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

/** A message row's model reference as `parseCoreMessage` reads it (CAN-6509). */
export function readCoreMessageModel(
  raw: unknown,
): CloudCoreModelRef | undefined {
  return readModelRef(coreModelRefSchema.parse(raw));
}

/** A message row's token usage as `parseCoreMessage` reads it (CAN-6509). */
export function readCoreMessageUsage(raw: unknown): CloudCoreUsage | undefined {
  return readUsage(usageSchema.parse(raw));
}

/** Core's finish-frame cost: `{available: true, totalCostUsd}` or unavailable. */
// Core sums per-step gateway costs into an exact decimal STRING; only the
// legacy inline fallback still sends a number. Both must parse, or a summed
// turn's cost silently vanishes from the usage meter.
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

/**
 * Core's reasoning summary, in the ONE schema covering both producers: the
 * persisted message column and the terminal `message.finish` frame carry the
 * same `{reasoningTextAvailable, reasoningText}` object.
 */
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

/**
 * Resolve a reasoning summary to the text a thinking block should show.
 *
 * `reasoningTextAvailable: false` with text attached is core contradicting
 * itself; the flag is the declaration, so it wins. An empty string is not
 * reasoning either — it would hydrate an empty "Thinking" block a live turn
 * never showed.
 *
 * `undefined` therefore means "no usable summary", NOT "core declared none":
 * the schema's `.catch(null)` folds a missing, null, or unreadable `thinking`
 * into the same answer as an explicit declaration of none. The two are not
 * distinguishable here, and no caller needs them to be — both mean the turn
 * shows whatever reasoning it already had.
 */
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
  // The only hard requirement on the whole boundary: the ledger's idempotency
  // key is derived from this id, so a message without one cannot be billed.
  id: z.string(),
  clientRequestId: z.string().min(1).optional().catch(undefined),
  seq: z.number().int().min(1).max(2_147_483_647).optional().catch(undefined),
  role: z.enum(['USER', 'ASSISTANT', 'SYSTEM', 'TOOL']).catch('SYSTEM'),
  content: z.unknown(),
  contentBlocks: assistantContentBlocksSchema,
  costUsd: z.unknown(),
  incurredCostUsd: z.unknown(),
  copiedHistoricalCostUsd: z.unknown(),
  // Core's column is JSON: a model snapshot, not an id. Read as a string too
  // so an older row that stored one still resolves.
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
  // Core's `thinking` column. `reasoningTextAvailable` gates the text, and the
  // text itself is a SUMMARY the harness emitted, never a raw chain of thought.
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
    // Core applies limit=1 to message-bearing items. Event-only turns are
    // independently projected and may make the total item count larger.
    items: z.array(terminalTranscriptItemSchema),
    messageWatermark: z.string().regex(/^(0|[1-9][0-9]*)$/),
    eventWatermark: z.string().regex(/^(0|[1-9][0-9]*)$/),
    previousCursor: z.string().nullable(),
    // A cursor in this direction means Core did not return the newest tail.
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
  // Read only as counts and presence (REG-3022 C2, R86); an unreadable
  // value reads as absent, never as an empty transcript.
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
    // Core's billing-profile DTO exposes the externalId as `id`, like every
    // other context-account DTO.
    id: z.string(),
    name: z.string().catch(''),
  }),
);

const sandboxTemplateSchema = z.object({
  id: z.string(),
  name: z.string().catch(''),
});

const sandboxTemplateListSchema = z.array(sandboxTemplateSchema);

// Core's repository DTO (`repositoryDto`) carries no `@type`. `id` is Core's UUID
// and is refused when it is not one, so GitHub's numeric id can never be parsed
// into the slot the create-project route reads.
const githubIdSchema = z.string().refine(isCanonicalGitHubId, {
  message: 'not a canonical GitHub id',
});

/** Bounds an access status kept as read; Core's own values are short enums. */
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
  // Free-form JSON: only the one identity key is read, and anything that is
  // not a canonical GitHub id string reads as "no recorded identity".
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

// The detail read's mounts must state BOTH command lists: a row without them is
// a list-shaped row, and "absent" must never be read as "no commands".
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

// `routes`/`expiresAt` are session-scoped: Core omits them (or sends null)
// while no sandbox session is live, so absence parses to the empty shape. A
// WRONG-TYPED value is different — it fails the read (no `.catch`), so a Core
// contract break surfaces as the warning state instead of masquerading as
// "sandbox not running".
//
// The worktree fields follow the same split. `errorCode`/`errorMessage`/
// `providerSessionId`/`projectMounts` are absent or null on a legacy body (they
// parse to `null`/`[]`), but a present wrong-typed value fails the read, and so
// does a mount that cannot be read: this is the readiness evidence, and a
// dropped mount would read as "no failure".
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
  // The sandbox's size, as Core states it; absent from older bodies.
  vcpus: z.number().int().positive().nullish().catch(null),
  memoryMb: z.number().int().positive().nullish().catch(null),
});

// Strict, unlike `sandboxSchema`'s `.catch('')`: this list is read to decide
// whether a sandbox of an exact name already exists, so an unreadable name must
// fail the list rather than read as "no such sandbox" and mint a second one.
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

/** The sample identity both `changes` and `diff` carry; older bodies omit it. */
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
      // Read by hand (allowlist), never validated as a whole: it is diagnostic.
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

/** A task row's text with credentials masked (CAN-9881); null when empty. */
function maskedTaskText(value: string | null | undefined): string | null {
  return value ? redactToolCallInputText(value) : null;
}

/** The value when it is one of `values`, else undefined. Cast-free narrowing. */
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
      // Core's copy of the spawn call's arguments, masked as the call's input
      // is (CAN-9881), before the clamp so it cannot cut a token short.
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

/**
 * A task row in its parsed JSON form (the parser moved to the shared
 * protocol, CAN-5976), with its title, description and prompt masked as
 * {@link parseCoreAgentTask} masks Core's (CAN-9901).
 */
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
  // The turn's token usage and price (REG-2943), read for the composer's
  // context meter. Both tolerant: display metadata never fails the frame.
  usage: usageSchema,
  cost: finishCostSchema,
  // The turn's final assistant message (an AI-SDK `ModelMessage`): `content` is
  // a plain string or a parts array, the same shape a transcript message has.
  // The runner delivers a recovered turn's whole reply here and nowhere else,
  // so dropping it loses the answer.
  finalMessage: z
    .object({
      content: z.unknown(),
      contentBlocks: assistantContentBlocksSchema,
    })
    .nullish()
    .catch(null),
  // Set by Core on a stored task message (REG-3095).
  messageId: z.string().min(1).nullish().catch(null),
  // The turn's completed reasoning summary. The same object core persists on
  // the message row — read here because a harness that streams no
  // `message.reasoning` deltas sends its reasoning ONLY on this frame.
  thinking: thinkingSchema,
});

const errorFrameSchema = z.object({
  errorCode: z.string().nullish().catch(null),
  message: z.string().nullish().catch(null),
  errorMessage: z.string().nullish().catch(null),
});

/**
 * Tool frames, in the ONE schema that covers both of core's producers: the SSE
 * stream narrows a tool event to `{toolName?, args|result, toolCallId?}`, while
 * the durable row persists the same fields plus the turn's `sourceKey`. Every
 * field is `.catch`-tolerant because a tool frame is display, not money — a
 * verbose tool that core clamped to a `… [truncated]` string must still render.
 *
 * A `tool.call` carries `args` and no `result`, and a `tool.result` the
 * reverse; neither carries `error`. That is fine and deliberate: `z.unknown()`
 * accepts an ABSENT key, so one schema reads both without either shape
 * failing. Do not "fix" these into `.optional()` — the pinned frames below
 * would catch it, but the churn keeps coming back.
 */
const toolFrameSchema = z.object({
  taskId: z.string().nullish().catch(null),
  toolCallId: z.string().nullish().catch(null),
  toolName: z.string().nullish().catch(null),
  // Persisted-only, and preferred when present: core's own poll path prefers
  // the model-facing name so an external tool reads the same on the durable
  // row as it does on the live frame (which only ever carries that name).
  modelToolName: z.string().nullish().catch(null),
  args: z.unknown(),
  result: z.unknown(),
  // Persisted-only. Core's lifecycle reaper writes `status: 'aborted'` with an
  // `error` when a session expires mid-call. The live contract drops both, so
  // an aborted call reaches the browser as a result frame with NO result at
  // all — reading them back here is the only way hydration can say what the
  // stream could not.
  status: z.string().nullish().catch(null),
  error: z.unknown(),
  sourceKey: z.string().nullish().catch(null),
});

const reasoningFrameSchema = z.object({
  taskId: z.string().nullish().catch(null),
  sourceKey: z.string().nullish().catch(null),
  // `delta` is core's own accepted alias for the same field.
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

/**
 * Read one `harness.event` payload into the kinds the chat surface renders.
 * `undefined` means "not for us": an unknown kind, an unreadable status, or a
 * payload that is not an object. Never a parse failure — the event is
 * informational and must not become a failed turn.
 */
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

/**
 * Read a `harness.event` payload of kind `task_error`. Undefined for every
 * other payload, including an unreadable task error, which then stays an
 * ignored harness event.
 */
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

/**
 * Render one free-form tool value as the string the part renderers read.
 *
 * Core sends `args`/`result` as a string, a JSON-serializable object, or its
 * own truncated string; one shared surface reads `data.input` WITHOUT a
 * stringify fallback, so an object left unresolved renders as nothing at all.
 */
function toolValueText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/**
 * A clamped failure envelope, recognized by the only part of it that survives
 * truncation. Anchored, so it cannot match ordinary tool output that merely
 * mentions the words.
 *
 * Covers the two shapes whose failing key core writes FIRST: the harness
 * envelope (`{isError: true, …}`) and the runner convention (`{success: false,
 * …}`). A clamped failure that happened to serialize some other key first is
 * not recoverable from the preview — the flag is simply gone by then.
 */
const CLAMPED_FAILURE_ENVELOPE =
  /^\{\s*"(?:isError"\s*:\s*true|success"\s*:\s*false)\b/;

/**
 * Whether a tool result body reports failure, using CORE'S OWN predicate
 * (`transcriptToolResultBodyFailed`). Copied deliberately rather than narrowed
 * to one case: core's runner tools signal failure in-band and inconsistently —
 * `success: false` here, `status: 'failed'` there, a populated `error`
 * elsewhere — so matching only the shape in front of you leaves the next tool
 * rendering its failure as a success.
 */
function toolResultBodyFailed(result: Record<string, unknown>): boolean {
  return (
    result.status === 'failed' ||
    result.status === 'error' ||
    result.success === false ||
    (Object.hasOwn(result, 'error') && result.error != null)
  );
}

/** The most useful human-readable text on a failing result body. */
function failureText(body: Record<string, unknown>): string | undefined {
  const direct = firstString(body, ['errorText', 'stderr', 'message']);
  if (direct !== undefined) return direct;
  const error = body.error;
  if (typeof error === 'string' && error.length > 0) return error;
  return isRecord(error)
    ? firstString(error, ['message', 'error', 'code'])
    : undefined;
}

/**
 * A command's own output, from the runner's command result body
 * (`{exitCode, output, status}`, the Codex `bash` tool of REG-3080).
 */
function commandOutput(body: Record<string, unknown>): string | undefined {
  return typeof body.output === 'string' &&
    (typeof body.exitCode === 'number' || body.exitCode === null)
    ? body.output
    : undefined;
}

/**
 * Split a tool result into its failure flag and its display text.
 *
 * The harness wraps a failed tool as `{isError: true, errorText}` BEFORE core
 * clamps the value, so the flag lives inside the payload; reading it back out
 * is what lets the renderer draw the error card instead of a success card.
 *
 * Past core's size ceiling that object is replaced by a truncated JSON STRING
 * (core's own contract: "either the original value shape or a string preview"),
 * which is why the string branch has to look for the envelope too. A tool that
 * failed with more output than the ceiling — a stack trace, a compiler dump —
 * would otherwise arrive with no readable flag at all and render as a SUCCESS.
 * The clamped text is kept verbatim rather than unwrapped: re-parsing a JSON
 * string cut mid-escape invents more risk than the surrounding braces cost.
 */
function resolveToolOutput(value: unknown): {
  output: string;
  isError: boolean;
} {
  if (isRecord(value)) {
    // The body that reports the failure: this result, or the one core nests a
    // level in — the same two places core's own detector looks.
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

/** Tools that spawn an agent task. Exact, case-sensitive names. */
const AGENT_SPAWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Agent',
  'Task',
  'spawnAgent',
  'spawn_agent',
]);

export function isAgentSpawnToolName(toolName: string): boolean {
  return AGENT_SPAWN_TOOL_NAMES.has(toolName);
}

/** The agent task fold's own bound on tasks; receiver lists share it. */
const CODEX_COLLAB_MAX_ENTRIES = 256;
/** The runner's bound on one native identity or configuration string. */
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
  // Masked here, the one constructor, since the fold merges a result's
  // prompt into the spawn card as well as the call's (CAN-9881).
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

/**
 * The Codex collaboration a tool call's arguments or a result's value
 * describe. A spawn needs only readable arguments, since the runner sends its
 * receivers with the result. A follow-up needs a recognized tool and a
 * receiver list, so a generic tool that happens to share a name stays a tool.
 * A result without a tool name qualifies when it carries a receiver list and
 * a status or state map. Malformed optional metadata is dropped field by field.
 */
function readCodexCollab(
  toolName: string | undefined,
  value: unknown,
): CloudCodexCollab | undefined {
  // The name first: an input is text now, and parsing every tool's is waste.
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

/** The collaboration a spawn part's display input or output describes. */
export function readCodexCollabEvidence(
  toolName: string | undefined,
  value: unknown,
): CloudCodexCollab | undefined {
  return readCodexCollab(toolName, value);
}

/**
 * Validate a normalized {@link CloudCodexCollab} that crossed a BFF hop.
 * Invalid metadata yields undefined; the caller keeps the rest of the event.
 */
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

/** Every valid task of a BFF `agentTasks` list, bounded like the fold. */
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

/**
 * The turn-scoped spawn keys a task answers to: its spawn turn and, for a
 * nested task, its parent's task stream in that turn, where the nested spawn
 * call is made.
 */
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

/**
 * Every cloud tool call the web reads is built here, so this is where its
 * input is masked (CAN-9881), with desktop's rule (CAN-9834): the stored
 * transcript, the live reply and the subagent rows all read `input`, and the
 * spawn fields are read from the masked text, never from raw `args`.
 */
function toToolCall(raw: z.infer<typeof toolFrameSchema>): CloudCoreToolCall {
  const toolName = toolNameOf(raw) ?? 'tool';
  const input = redactToolCallInput(toolValueText(raw.args));
  const agentSpawn = readAgentSpawn(toolName, input);
  const codexCollab = readCodexCollab(toolNameOf(raw), input);
  return {
    ...(raw.toolCallId ? { toolCallId: raw.toolCallId } : {}),
    // An unnamed tool still renders; the shared card falls back to this label
    // rather than dropping a call the model actually made.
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
  // A durable abort row carries its failure OUTSIDE `result`; prefer it, since
  // `result` is absent entirely on that row and would otherwise read as a
  // successful tool that returned nothing.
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

/**
 * One page of Core's live sandbox file search (REG-3122,
 * `POST .../files/search`), the canonical `worker.filesystem.search` walk.
 */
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

// No per-match refinement: a page holds up to 25,000 matches.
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

/** First non-empty string among `keys` — the free-form payload probe, contained. */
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
    // An unlabelled artifact is labelled by its own file name, so display code
    // never has to re-derive a fallback.
    label: raw.label ?? name,
    // Only `blob` changes how content is fetched; every other storage kind
    // (including core's `external`) reads inline-or-nothing.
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

/**
 * Classify a message's cost. Anything this cannot turn into money is reported
 * rather than guessed at: `invalid` is a value core sent that is unusable
 * (unparseable, or negative, which a gateway cost never legitimately is), and
 * the caller is expected to make noise about it — silently skipping it is
 * revenue destroyed with no trace.
 *
 * The BILLABLE value is the original string, never the parsed float, so the
 * Decimal conversion downstream stays exact.
 */
export function classifyCost(
  role: CloudCoreMessage['role'],
  costUsd: unknown,
  incurredCostUsd: unknown,
  copiedHistoricalCostUsd: unknown,
): CloudCoreCost {
  // Copied history is display-only and never billable in the destination
  // session. For split rows, incurred cost is the billable source of truth.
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

/**
 * A user message's attachments, portable fields only (never a path or a hosted
 * source). Core's message DTO carries them in `attachments`; its conversation
 * snapshot only in the blob-stored `user-image` and `user-file` items of
 * `additionalContext`, from which that DTO derives them.
 */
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
  // A subagent's USER text is the parent agent's (CAN-9901).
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

/**
 * Parse one durable CLIENT event page (`GET agent-sessions/:id/events`).
 *
 * Per-entry tolerant, unlike the money-carrying lists above: this feed is
 * display evidence for reload, so one unreadable row must not blank a whole
 * transcript's tools. A row keeps its place even when core sent no usable
 * `occurredAt` — it simply carries no source time.
 *
 * The page therefore reports what core SENT (`pageSize`, `lastSeq`) alongside
 * what could be read. Both exist because the caller walks this endpoint by
 * cursor: deciding "was that the last page?" from the readable rows would let
 * one skipped row end the walk, and taking the next cursor from the last
 * readable row would re-read every unreadable row after it forever.
 */
export interface CloudCoreSessionEventPage {
  readonly events: readonly CloudCoreSessionEvent[];
  /** Rows core returned, counted BEFORE any was skipped as unreadable. */
  readonly pageSize: number;
  /** `seq` of core's last row, readable or not; absent if even that was not. */
  readonly lastSeq?: string;
}

/** A row's `seq`, read on its own — the cursor survives an unreadable row. */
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
  // Walk backwards: the cursor must come from core's LAST row even when that
  // row is the one this parser could not read.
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

/** Strict whole-response parser for Core's atomic terminal-tail contract. */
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

/**
 * Resolve a durable `tool.call` / `tool.result` row's payload. Returns
 * `undefined` for every other event type, so a caller can walk a mixed page
 * without re-deriving the type test.
 */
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

/** Resolve one durable harness warning without special-casing its code. */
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

/**
 * A durable task message (REG-3095) as the message row Core stored for it:
 * a `message.finish` event with a `taskId`, a `messageId` and blocks. A task
 * message carries no cost of its own; it is never billed from here.
 */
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

/** Resolve one durable harness event the chat renders; other kinds are skipped. */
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

/** Strict parser for Core's content-addressed blob diff response. */
export function parseCoreMissingCapabilityBlobs(
  data: unknown,
): CloudWireParseResult<readonly string[]> {
  const parsed = missingCapabilityBlobsSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: parsed.data.missing };
}

/**
 * Parse a context account's billing-profile list.
 *
 * Whole-list, not per-entry tolerant: the list is read to decide whether this
 * account already HAS its cloud billing profile, so an entry dropped as
 * unreadable would read as "no profile yet" and buy a second one.
 */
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

/**
 * Parse a context account's sandbox-template list.
 *
 * Whole-list, not per-entry tolerant — the same reason as the billing profiles
 * above: the list is read to decide whether this account already HAS its cloud
 * template, so an entry dropped as unreadable would read as "no template yet"
 * and create a second one under a name Core will not let it keep.
 */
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

/** Strict whole-list parser for Core's cumulative sandbox-usage contract. */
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

/**
 * Parse a project source's repository listing (a BARE array, no envelope).
 *
 * Whole-list, not per-entry tolerant: the list is searched by GitHub id to
 * decide whether a repository is granted, so an entry dropped as unreadable
 * would read as "not granted" and send the caller to the wrong recovery.
 */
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

/** Parse the bare project DTO a repository-backed create answers (200 or 201). */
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

/**
 * Parse the command rows a setup/teardown replacement answers with, whole-list.
 * An empty array is a real answer (the cleared set), not a missing one.
 */
export function parseCoreSandboxTemplateCommands(
  data: unknown,
): CloudWireParseResult<readonly CloudCoreSandboxTemplateCommand[]> {
  const parsed = templateCommandListSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: parsed.data.map(toTemplateCommand) };
}

/**
 * Parse the mount a template-project create answers with. Command arrays the
 * response may also carry are ignored: a fresh mount has none, and the detail
 * read is the only source a caller verifies commands against.
 */
export function parseCoreSandboxTemplateMount(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxTemplateMount> {
  const parsed = templateMountSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: toTemplateMount(parsed.data) };
}

/**
 * Parse one sandbox template read by id, mounts and command lists included.
 *
 * Strict where adoption depends on it: `projects`, `files` and both command
 * lists of every mount must be present, so a list-shaped row (which omits the
 * command arrays) fails the read instead of passing as "an empty template".
 */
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

/**
 * Parse a sandbox read for the host-mode routes surface (REG-2860).
 *
 * Per-entry tolerant on `routes`, like artifacts: a route is a display
 * concern, so one unreadable entry is dropped and the rest still render. A
 * malformed top-level body still fails the read.
 */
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

/** Parse `GET sandboxes`: Core's list is a bare JSON array of sandboxes. */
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

/**
 * Parse the 202 body of `POST sandboxes/:id/stop`. The `@type` is the whole
 * acknowledgement, so a 2xx body without it is not reported as a stop request.
 */
export function parseCoreSandboxStopRequested(
  data: unknown,
): CloudWireParseResult<CloudCoreSandboxStopRequested> {
  const parsed = sandboxStopRequestedSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  return { ok: true, value: { requested: true } };
}

/** Parse `POST sandboxes/:id/teardown`: `SKIPPED`, or `STARTED` with a command. */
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

/**
 * Parse a sandbox archive fence (`POST`/`GET sandboxes/:id/archive-fence`).
 * A body for another fence than the one asked for is unreadable.
 */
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

/**
 * Parse a membership operation, which must be the one asked for (`expected`
 * names the sandbox, and the operation once its id is known).
 */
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

/** Parse `GET sandboxes/:id/commands/:commandId` to the fields a poller reads. */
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

/**
 * Parse `GET agent-sessions/:id/git/status`. Whole-sample strict: an entry
 * dropped as unreadable would read as a repository that was never sampled.
 */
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

/** Parse `GET agent-sessions/:id/git/changes` to the head and the changed files. */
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

/**
 * Parse `GET agent-sessions/:id/git/changes` for any scope, keeping the
 * sample's identity, its range and every file field.
 */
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
      files: files.map(
        (file): CloudCoreGitChangeSetFile => ({
          filePath: file.filePath,
          status: file.status,
          previousPath: file.previousPath ?? null,
          staged: file.staged ?? null,
          insertions: file.insertions ?? null,
          deletions: file.deletions ?? null,
          binary: file.binary ?? false,
        }),
      ),
    },
  };
}

/** Parse `GET agent-sessions/:id/git/diff`: one path's patch and its bounds. */
export function parseCoreGitDiff(
  data: unknown,
): CloudWireParseResult<CloudCoreGitDiff> {
  const parsed = gitDiffSchema.safeParse(data);
  if (!parsed.success) return { ok: false, issue: issueOf(parsed.error) };
  const { path, patch, binary, ...sample } = parsed.data;
  return { ok: true, value: { ...gitSampleOf(sample), path, patch, binary } };
}

/** Keep only the allowlisted string entries of an error's `details`. */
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

/**
 * Parse an `agent_session_git_operation` (a mutation's answer, or a poll).
 *
 * The invariants Core documents are enforced rather than trusted, because a
 * caller acts on them without re-checking: `result` is present exactly when the
 * operation `SUCCEEDED`, and its `type` is the operation's own. A body that
 * breaks either is a contract violation, never a result of the wrong shape.
 */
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

/**
 * Classify one SSE frame. Total by construction: an event this surface does not
 * handle becomes `ignored`, and data it cannot read becomes `unparseable` — the
 * caller decides what to do with either, but neither can vanish.
 *
 * `data` is whatever `JSON.parse` produced (pass `undefined` when it threw).
 */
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
      // Only a non-empty flattening is carried: a content array holding no text
      // part flattens to '', and that must not read as "the answer is empty".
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
      // Informational, never fatal: a kind the surface does not render (or a
      // payload it cannot read) is classified as ignored, not unparseable, so
      // a new harness event can never fail the turn it arrives in.
      const taskError = readAgentTaskError(data);
      if (taskError !== undefined) return { type: 'task.error', ...taskError };
      const harnessEvent = readHarnessEvent(data);
      return harnessEvent === undefined
        ? { type: 'ignored', event }
        : { type: 'harness.event', ...harnessEvent };
    }

    case 'task.upsert': {
      // Never fatal: an unreadable task frame is ignored, not unparseable, so
      // it cannot fail the root turn it arrives in (see the mapper's
      // `unparseable` case). The frame is `{agentSessionId, task}`.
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
      // sandbox.status / heartbeat / lifecycle frames are intentionally not
      // surfaced — but they are classified, so "core sent something new" is
      // visible to the caller.
      return { type: 'ignored', event };
  }
}

/**
 * The agent task a parsed frame belongs to; undefined for the root agent and
 * for frames that are not scoped (task.upsert itself, artifacts, errors, ...).
 */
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

/** The `taskId` on a raw core frame payload, for readers that keep the payload. */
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

/** A durable sandbox terminal (REG-3104), as Core's daemon describes it. */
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

/**
 * The terminal a create answers. Its `attach` carries a write token: it is
 * neither parsed nor kept here.
 */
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

/**
 * A durable terminal's attach credential: `token` is a 60 s write token for
 * one terminal and owner. Server-side only: never log, store or return it.
 */
export type CoreSessionTerminalAttach = Omit<
  z.output<typeof sessionTerminalAttachSchema>,
  '@type'
>;

export function parseCoreSessionTerminalAttach(
  value: unknown,
): CloudWireParseResult<CoreSessionTerminalAttach> {
  // Core answers `{ terminal, attach }`; only the credential is kept.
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
