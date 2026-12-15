// ---------------------------------------------------------------------------
// Request/response types for the slice of the agentic-core public API the Cloud
// POC consumes.
//
// The RESPONSE shapes are no longer described here: every core payload is
// parsed at the wire boundary (`@/lib/cloud/core-wire`) into an internal model,
// and the facade returns those. This module keeps the request DTOs plus the
// aliases call sites already use, so a reader who knows `CoreMessage` still
// finds it.
// ---------------------------------------------------------------------------

/** The transcript message model, under the name its call sites already use. */
export type { CloudCoreMessage as CoreMessage } from '@/lib/cloud/core-wire';

/** The session git models, under the names the facade and its callers use. */
export type {
  CloudCoreGitChanges as CoreGitChanges,
  CloudCoreGitChangeSet as CoreGitChangeSet,
  CloudCoreGitDiff as CoreGitDiff,
  CloudCoreGitScope as CoreGitScope,
  CloudCoreGitOperation as CoreGitOperation,
  CloudCoreGitStatus as CoreGitStatus,
} from '@/lib/cloud/core-wire';

import type {
  CloudCoreDeliverable,
  CloudCoreMessage,
} from '@/lib/cloud/core-wire';
import type { CapabilityBundleV1 } from '@canopy/protocol/capability-bundle';
import type { CoreThinkingLevel } from '@canopy/protocol/thinking';

export type { CoreThinkingLevel } from '@canopy/protocol/thinking';
export type CoreThinkingUpdate = CoreThinkingLevel | null;

/**
 * One mount's checkout in a sandbox create body (`projectCheckoutOverrides`),
 * exactly Core's wire union: either an existing branch alone, or a new branch
 * together with the base it starts from (Core refuses `existingBranch` beside
 * `baseSha`). `templateProjectId` names a mount of the sandbox template.
 */
export type CoreProjectCheckoutOverride = (
  | {
      readonly templateProjectId: string;
      readonly newBranch: string;
      readonly baseRef: string;
      readonly baseSha: string;
    }
  | {
      readonly templateProjectId: string;
      readonly existingBranch: string;
    }
) & {
  /**
   * Core's rebuild path override: mount the template project here (relative
   * to /vercel/sandbox: `workspace`, `workspace/repos/<id>` or a sibling
   * `<name>`) instead of the template's own path. Only a moved worktree's
   * rebuild sends it; absent keeps Core's fingerprint unchanged.
   */
  readonly subdirectoryName?: string;
};

/**
 * The query every session git mutation shares. The sandbox binding (`key`) is
 * always the cloud one and `repoId` is a body field: Core rejects a `repoId` or
 * `expectedGeneration` in a mutation's query.
 */
export interface CoreGitMutationQuery {
  /** Only an explicit `true` may materialize a stopped (billable) sandbox. */
  readonly wake: boolean;
  /** How long Core waits for a terminal status before answering (0 to 25000). */
  readonly waitMs: number;
  /** The archive fence owner's credential; sent only when given. */
  readonly archiveFenceId?: string;
}

/** `POST git/checkpoint`. `expectedBranch` is `null` for a detached HEAD. */
export interface CoreGitCheckpointRequest {
  readonly repoId: string;
  readonly expectedHeadSha: string;
  readonly expectedBranch: string | null;
  /** Optional precondition on the sandbox's provider generation. */
  readonly expectedGeneration?: string;
}

/**
 * `POST git/restore-checkpoint`: reads `sourceSandboxId`'s checkpoint into a
 * clean destination at `expectedHeadSha` on `expectedBranch`.
 */
export interface CoreGitRestoreCheckpointRequest {
  readonly repoId: string;
  readonly expectedHeadSha: string;
  readonly expectedBranch: string | null;
  readonly expectedCheckpointSha: string;
  readonly sourceSandboxId: string;
}

/** `POST git/fetch`: updates remote refs without moving the checkout. */
export interface CoreGitFetchRequest {
  readonly repoId: string;
  readonly expectedGeneration?: string;
}

/** `POST git/commit` of everything (`all: true`) as `author` (REG-3025). */
export interface CoreGitCommitRequest {
  readonly repoId: string;
  readonly expectedHeadSha: string;
  readonly expectedBranch?: string;
  readonly message: string;
  readonly all: true;
  readonly author: { readonly name: string; readonly email: string };
  /** May overlap this session's running turn; only an agent's own request sends it. */
  readonly allowActiveTurn?: true;
}

/** `POST git/push` and `POST git/pull` of the pinned head (REG-3025). */
export interface CoreGitPinnedHeadRequest {
  readonly repoId: string;
  readonly expectedHeadSha: string;
  readonly expectedBranch: string;
  /** May overlap this session's running turn; only an agent's own request sends it. */
  readonly allowActiveTurn?: true;
}

/** `POST git/branch`: a local rename that leaves a published branch alone. */
export interface CoreGitBranchRenameRequest {
  readonly repoId: string;
  readonly expectedBranch: string;
  readonly expectedHeadSha: string;
  readonly name: string;
  readonly onlyIfUnpublished: true;
}

/**
 * A resolved capability bundle handed to agentic-core as an opaque,
 * digest-verified blob (REG-2782). `payload` is the full `CapabilityBundleV1`;
 * `digest` is `cb:v1:` + base64url sha256 over its canonical serialization, so
 * the core side can re-serialize, re-hash, and reject on mismatch. Core
 * consumes the bundle's skills and file trees; its instructions currently pass
 * through opaquely, so Canopy also projects them onto the consumed
 * `customInstructions` session-start field.
 */
export interface SessionCapabilityBundle {
  readonly digest: string;
  readonly payload: CapabilityBundleV1;
}

export interface StartSessionInput {
  readonly protocolVersion?: 2;
  readonly agentDefinitionId: string;
  readonly contextAccountBillingProfileId: string;
  /** Verified owner email used by Core to request a scoped billing token. */
  readonly billingOwnerEmail?: string;
  readonly billingOwnerExternalId?: string;
  /** Stable Canopy account identity, retained when a guest account is transferred. */
  readonly billingAccountExternalId?: string;
  readonly title?: string;
  /**
   * User-authored guidance appended to the session prompt at start. This is
   * intentionally absent from `PostMessageInput`: Core accepts it only when a
   * session starts and rejects unknown message fields.
   */
  readonly customInstructions?: string;
  readonly modelDefinitionId?: string;
  readonly thinkingEffort?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  /**
   * The context-account sandbox (externalId) this session joins. Required: a
   * cloud chat always attaches to the sandbox its WORKSPACE owns, so there is
   * no inline-provisioning branch to fall back to.
   */
  readonly attachSandboxId: string;
  /** Additional hostnames allowed for outbound sandbox requests. */
  readonly egressAllowedHosts?: readonly string[];
  /**
   * Capability bundle to activate for the session (REG-2782). Optional and
   * omitted from the outgoing request when absent, so sessions started without
   * selections produce byte-identical start bodies to before this field
   * existed.
   */
  readonly capabilityBundle?: SessionCapabilityBundle;
  /**
   * The session has the managed delegation tools (CAN-6301), so Core starts
   * its harness without native subagents (agentic-core CAN-6299). Omitted
   * from the request unless true.
   */
  readonly managedDelegation?: boolean;
}

export interface StartSessionResult {
  readonly agentSessionId: string;
  readonly status: string;
  readonly idempotent?: boolean;
}

export interface ForkSessionInput {
  /** Lowercase values select Core's fork behavior. Omit for a branch fork. */
  readonly mode?: 'continue';
  /** Canopy creates a quiet fork and lets the user's next message start it. */
  readonly startImmediately: false;
  readonly fastMode?: boolean;
  /** Core mints protocol 1 when omitted, so a v2 replacement must name it. */
  readonly protocolVersion?: 2;
}

export interface ForkSessionResult {
  readonly agentSessionId: string;
  readonly sourceAgentSessionId: string;
  readonly forkedFromLastMessageSeq: string | null;
  readonly status: string;
  readonly idempotent: boolean;
}

export interface PostMessageInput {
  readonly text: string;
  /** Stable caller-owned idempotency key for this logical message. */
  readonly clientRequestId?: string;
  /** Per-message model override; applies from this turn onward. */
  readonly modelDefinitionId?: string;
  /** Per-message thinking override; omitted means inherit the session setting. */
  readonly thinkingLevel?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  /**
   * Hot-swapped capability bundle riding this turn (REG-2782). The runner
   * applies it at the turn boundary (REG-2778's `selectTurnBundle`); omitted
   * from the outgoing request when absent so ordinary sends keep their exact
   * pre-existing body.
   */
  readonly capabilityBundle?: SessionCapabilityBundle;
  readonly additionalContext?: readonly CoreAdditionalContextItem[];
  /** Sent only to a Core that advertises `message-sender`. */
  readonly sender?: CoreMessageSender;
}

/**
 * Who sent a message on the user's behalf (`@/lib/cloud/cloud-agent-sender`):
 * stored and returned by Core, never shown to the model.
 */
export type CoreMessageSender = { readonly kind: string } & Readonly<
  Record<string, string | boolean>
>;

export interface CoreAttachmentRef {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly source: string;
  readonly filename: string;
  readonly size: number;
  readonly storageKind: 'blob';
  readonly contentSha256: string;
}

/** A context item the user attached or pinned; the turn shows it. */
export type CoreUserContextItem =
  | {
      readonly kind: 'user-image' | 'user-file';
      readonly attachment: CoreAttachmentRef;
    }
  | {
      readonly kind: 'workspace-file';
      readonly workspaceFile: { readonly fileId: string };
    };

/**
 * Text Canopy gives the model for this turn only, stored apart from the
 * message content (`@/lib/cloud/cloud-hidden-context`). `placement` is sent
 * only to a Core that advertises `context-item-placement`.
 */
export interface CoreModelContextItem {
  readonly kind: `canopy-${string}`;
  readonly modelContent: string;
  readonly placement?: 'context' | 'instruction';
  /**
   * The facade's own flag, never sent: a Core that cannot place the item as
   * an instruction does not get it at all, rather than fenced as context.
   */
  readonly instructionOnly?: true;
}

export type CoreAdditionalContextItem =
  | CoreUserContextItem
  | CoreModelContextItem;

export interface PostMessageResult {
  readonly message: CloudCoreMessage;
  readonly replayed: boolean;
  readonly resumed?: boolean;
  /** SSE cursor to resume this turn's stream from. */
  readonly streamAfter?: string;
}

/**
 * Who asked Core to interrupt a turn: the user's Stop, or another chat's
 * agent (CAN-6306). Core stores it on the interrupt signal as given.
 */
export type CoreTurnInterruptReason = 'user' | 'agent';

export type AgentTurnInterruptResult =
  | { readonly outcome: 'interrupt_requested'; readonly turnId: string }
  | { readonly outcome: 'already_terminal'; readonly turnId: string }
  | {
      readonly outcome: 'superseded';
      readonly turnId: string;
      readonly activeTurnId?: string;
    };

export interface CoreModelDefinition {
  readonly id: string;
  readonly name: string;
  /** Core's own human-readable model summary, when it declares one. */
  readonly description?: string;
  /** Core's declared context window in tokens; null when it declares none. */
  readonly contextWindow?: number | null;
  readonly provider?: string;
  readonly gatewayId?: string;
  /** Exact alternate AI Gateway slug used when Fast mode is enabled. */
  readonly fastGatewayId?: string | null;
  /** Core-derived capability signal for native Fast mode. */
  readonly fastModeSupported?: boolean;
  readonly isActive?: boolean;
  /** Harness core binds this model to; null for a loop-driven row. */
  readonly harness?: 'CLAUDE_CODE' | 'CODEX' | null;
  readonly thinkingEffortLevels?: readonly string[];
  readonly agentModelFamily?: {
    readonly identifier: string;
    readonly name: string;
  } | null;
}

/**
 * Agent definition (persona). Only the field the web surface needs: the model
 * Core runs when a turn carries no explicit override.
 */
export interface CoreAgentDefinition {
  readonly id: string;
  readonly name?: string;
  readonly defaultAgentModelDefinition?: {
    readonly id: string;
    readonly name?: string;
    readonly gatewayId?: string;
  };
}

export type CoreDeliverableRef = CloudCoreDeliverable;

export interface CoreDeliverablePage {
  readonly deliverables: readonly CoreDeliverableRef[];
  readonly nextCursor: string | null;
}

export interface CoreWorkspaceFileVersion {
  readonly id: string;
  readonly number: number;
  readonly sourceKind: 'ATTACHMENT' | 'DELIVERABLE' | 'UPLOAD';
  readonly createdByAgentSessionId: string | null;
  readonly filename: string;
  readonly mediaType: string;
  readonly size: number;
  readonly contentSha256: string;
  readonly createdAt: string;
}
export interface CoreWorkspaceFileRef {
  readonly id: string;
  readonly name: string;
  readonly origin: 'UPLOAD' | 'GENERATED';
  readonly originAgentSessionId: string | null;
  readonly removedAt: string | null;
  readonly version: CoreWorkspaceFileVersion;
  readonly contentPath: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface CoreWorkspaceFilesRepairResult {
  readonly status: 'done' | 'partial' | 'failed';
  readonly nextCursor: string | null;
  readonly adoptedAttachments: number;
  readonly adoptedDeliverables: number;
  readonly skippedSessions: readonly string[];
}
export interface CoreWorkspaceFilePage {
  readonly items: readonly CoreWorkspaceFileRef[];
  readonly nextCursor: string | null;
  readonly repair: CoreWorkspaceFilesRepairResult;
}

/**
 * `POST …/sandboxes/:id/membership-operations` (Add repository, Task 4): one
 * fenced append of project mounts to a live sandbox. The digests are
 * `base64url(sha256(secret))` of Web's two decision secrets; Core never sees
 * a secret until Web sends the one it decided.
 */
export interface CoreSandboxMembershipClaim {
  readonly idempotencyKey: string;
  /** The sandbox's current project-mount ids. */
  readonly expectedMountIds: readonly string[];
  readonly additions: readonly {
    /** The Core project, in this account. */
    readonly projectId: string;
    /** Freeze this template mount's setup commands without dispatching them. */
    readonly templateProjectId?: string;
    /** `/vercel/sandbox/workspace/repos/<id>`. */
    readonly mountPath: string;
    readonly checkout: {
      readonly newBranch: string;
      readonly baseRef: string;
      readonly baseSha: string;
    };
  }[];
  readonly commitDigest: string;
  readonly cancelDigest: string;
}
