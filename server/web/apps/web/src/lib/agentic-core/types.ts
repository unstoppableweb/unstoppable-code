export type { CloudCoreMessage as CoreMessage } from '@/lib/cloud/core-wire';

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
  readonly subdirectoryName?: string;
};

export interface CoreGitMutationQuery {
  readonly wake: boolean;
  readonly waitMs: number;
  readonly archiveFenceId?: string;
}

export interface CoreGitCheckpointRequest {
  readonly repoId: string;
  readonly expectedHeadSha: string;
  readonly expectedBranch: string | null;
  readonly expectedGeneration?: string;
}

export interface CoreGitRestoreCheckpointRequest {
  readonly repoId: string;
  readonly expectedHeadSha: string;
  readonly expectedBranch: string | null;
  readonly expectedCheckpointSha: string;
  readonly sourceSandboxId: string;
}

export interface CoreGitFetchRequest {
  readonly repoId: string;
  readonly expectedGeneration?: string;
}

export interface CoreGitCommitRequest {
  readonly repoId: string;
  readonly expectedHeadSha: string;
  readonly expectedBranch?: string;
  readonly message: string;
  readonly all: true;
  readonly author: { readonly name: string; readonly email: string };
  readonly allowActiveTurn?: true;
}

export interface CoreGitPinnedHeadRequest {
  readonly repoId: string;
  readonly expectedHeadSha: string;
  readonly expectedBranch: string;
  readonly allowActiveTurn?: true;
}

export interface CoreGitBranchRenameRequest {
  readonly repoId: string;
  readonly expectedBranch: string;
  readonly expectedHeadSha: string;
  readonly name: string;
  readonly onlyIfUnpublished: true;
}

export interface SessionCapabilityBundle {
  readonly digest: string;
  readonly payload: CapabilityBundleV1;
}

export interface StartSessionInput {
  readonly protocolVersion?: 2;
  readonly agentDefinitionId: string;
  readonly contextAccountBillingProfileId: string;
  readonly billingOwnerEmail?: string;
  readonly billingOwnerExternalId?: string;
  readonly billingAccountExternalId?: string;
  readonly title?: string;
  readonly customInstructions?: string;
  readonly modelDefinitionId?: string;
  readonly thinkingEffort?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly attachSandboxId: string;
  readonly egressAllowedHosts?: readonly string[];
  readonly capabilityBundle?: SessionCapabilityBundle;
  readonly managedDelegation?: boolean;
}

export interface StartSessionResult {
  readonly agentSessionId: string;
  readonly status: string;
  readonly idempotent?: boolean;
}

export interface ForkSessionInput {
  readonly mode?: 'continue';
  readonly startImmediately: false;
  readonly fastMode?: boolean;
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
  readonly clientRequestId?: string;
  readonly modelDefinitionId?: string;
  readonly thinkingLevel?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly capabilityBundle?: SessionCapabilityBundle;
  readonly additionalContext?: readonly CoreAdditionalContextItem[];
  readonly sender?: CoreMessageSender;
}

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

export type CoreUserContextItem =
  | {
      readonly kind: 'user-image' | 'user-file';
      readonly attachment: CoreAttachmentRef;
    }
  | {
      readonly kind: 'workspace-file';
      readonly workspaceFile: { readonly fileId: string };
    };

export interface CoreModelContextItem {
  readonly kind: `canopy-${string}`;
  readonly modelContent: string;
  readonly placement?: 'context' | 'instruction';
  readonly instructionOnly?: true;
}

export type CoreAdditionalContextItem =
  | CoreUserContextItem
  | CoreModelContextItem;

export interface PostMessageResult {
  readonly message: CloudCoreMessage;
  readonly replayed: boolean;
  readonly resumed?: boolean;
  readonly streamAfter?: string;
}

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
  readonly description?: string;
  readonly contextWindow?: number | null;
  readonly provider?: string;
  readonly gatewayId?: string;
  readonly fastGatewayId?: string | null;
  readonly fastModeSupported?: boolean;
  readonly isActive?: boolean;
  readonly harness?: 'CLAUDE_CODE' | 'CODEX' | null;
  readonly thinkingEffortLevels?: readonly string[];
  readonly agentModelFamily?: {
    readonly identifier: string;
    readonly name: string;
  } | null;
}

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

export interface CoreSandboxMembershipClaim {
  readonly idempotencyKey: string;
  readonly expectedMountIds: readonly string[];
  readonly additions: readonly {
    readonly projectId: string;
    readonly templateProjectId?: string;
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
