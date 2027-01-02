import type { CodexSpeed } from '@canopy/protocol/automations';
import type {
  RemoteControlAskUserQuestion,
  RemoteControlAskUserQuestionAnswer,
  RemoteControlFileRoot,
} from '@canopy/protocol/remote-control/shell';
import type { PlanRecord, PlanSource } from '@canopy/protocol/canopy-core';
import type { ThinkingLevel } from '@canopy/protocol/thinking';

export interface WireSidebarItem {
  readonly id: string;
  readonly type: string;
  readonly repoPath?: string;
  readonly worktrees?: readonly WireWorktreeRef[];
  readonly [field: string]: unknown;
}

export interface WireWorktreeRef {
  readonly uuid?: string;
  readonly displayName?: string;
  readonly id?: string;
  readonly storageKey?: string;
  readonly createdAt?: string;
  readonly pausedHookKeys?: readonly string[];
}

export interface WireProjectsFile {
  readonly items: readonly WireSidebarItem[];
}

export interface WireFileTreeRoot {
  readonly repoId: string;
  readonly repoName: string;
  readonly absolutePath: string;
  readonly rootKind?: RemoteControlFileRoot['rootKind'];
}

export interface WireFileTreeRoots {
  readonly roots: readonly WireFileTreeRoot[];
}

export interface WireFileTreeDirectory {
  readonly entries: readonly {
    readonly name: string;
    readonly relativePath: string;
    readonly kind: 'file' | 'directory';
  }[];
}

export interface WireFileIndex {
  readonly repos: readonly {
    readonly repoId: string;
    readonly truncated?: boolean;
    readonly files: readonly { readonly relativePath: string }[];
  }[];
}

export interface WireFileContent {
  readonly kind: string;
  readonly content: string;
  readonly sizeBytes: number;
  readonly modifiedAtMs: number;
  readonly truncated: boolean;
  readonly canonical?: {
    readonly fileRootId: string;
    readonly sizeBytes: number;
    readonly version: string;
    readonly truncated: boolean;
    readonly modifiedAt: string;
  };
}

export interface WireFileSaved {
  readonly sizeBytes: number;
  readonly modifiedAtMs: number;
}

export interface WireFileReference {
  readonly canonical?: {
    readonly kind: string;
    readonly fileRootId?: string;
    readonly relativePath?: string;
  };
}

export interface WireFileDiff {
  readonly oldValue: string;
  readonly newValue: string;
  readonly filePath: string;
  readonly truncated: boolean;
  readonly binary: boolean;
}

export interface WireTrackedPlan {
  readonly id: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly source: string;
  readonly title: string;
  readonly content: string;
  readonly reviewStatus: string;
  readonly updatedAt: string;
  readonly latestRevisionNumber: number;
  readonly approvedAt?: string;
  readonly dismissedAt?: string;
  readonly hidden?: boolean;
  readonly revisions: readonly {
    readonly revisionNumber: number;
    readonly content: string;
    readonly source: string;
    readonly reviewStatus: string;
    readonly approvedAt?: string;
    readonly dismissedAt?: string;
  }[];
}

export interface WireUpdateTrackedPlanRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
  expectedRevision?: number;
  expectedSource?: PlanSource;
  expectedReviewStatus?: PlanRecord['reviewStatus'];
  content?: string;
  title?: string;
  source?: PlanSource;
  reviewStatus?: PlanRecord['reviewStatus'];
  linkedExecutionId?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
  chatId?: string;
  initiationSource?: 'user';
}

export type WireScriptRunRequest =
  | {
      target: 'project';
      scriptName: string;
      projectId: string;
      worktreeId: string;
    }
  | {
      target: 'workspace-root';
      scriptName: string;
      workspaceId: string;
      worktreeId: string;
    }
  | {
      target: 'workspace-repo';
      scriptName: string;
      workspaceId: string;
      worktreeId: string;
      repoId: string;
    };

export type WireHookRunRequest =
  | {
      target: 'project';
      triggerName: string;
      projectId: string;
      worktreeId: string;
    }
  | {
      target: 'workspace-root';
      triggerName: string;
      workspaceId: string;
      worktreeId: string;
    }
  | {
      target: 'workspace-repo';
      triggerName: string;
      workspaceId: string;
      worktreeId: string;
      repoId: string;
    };

export interface WireAgentModelConfig {
  thinkingLevel?: ThinkingLevel;
  speed?: CodexSpeed;
  fastMode?: boolean;
}

export interface WireChatCommandResult {
  readonly outcome: string;
  readonly reason?: string;
  readonly commandId?: string;
  readonly revision?: number;
  readonly entityId?: string;
  readonly messageId?: string;
}

export interface WireChatCancelResult {
  readonly resumableTurn?: { readonly userMessageId: string };
  readonly outcome?: 'stop_requested' | 'turn_not_active';
}

export interface WirePendingQuestion {
  readonly requestId: string;
  readonly chatId: string;
  readonly delivery?: 'async';
  readonly questions: RemoteControlAskUserQuestion[];
  readonly answers?: RemoteControlAskUserQuestionAnswer[];
  readonly answeredAt?: number;
  readonly dismissedAt?: number;
  readonly toolUseId?: string;
}

export interface WireBotList {
  readonly bots: readonly {
    readonly botId: string;
    readonly kind?: string;
    readonly name?: string;
    readonly primaryChatId?: string | null;
  }[];
}

export interface WireChatState {
  readonly tabsFile: {
    readonly activeTabId?: string;
    readonly pendingQuestions?: readonly WirePendingQuestion[];
    readonly tabs: readonly {
      readonly id: string;
      readonly kind?: string;
      readonly title?: string;
      readonly customTitle?: string;
      readonly createdAt?: string;
      readonly archivedAt?: string;
      readonly role?: string;
      readonly model?: string;
      readonly providerType?: string;
      readonly executionHarness?: string;
      readonly messages?: readonly unknown[];
      readonly transcript?: {
        readonly messageCount?: number;
        readonly committedMessageCount?: number;
      };
      readonly pendingPlanExit?: unknown;
    }[];
  };
  readonly runtimeByChatId?: Readonly<
    Record<
      string,
      {
        readonly status?: string;
        readonly queuedMessageIds?: readonly string[];
      }
    >
  >;
}

export interface WireModelRegistryEntry {
  readonly id: string;
}

export interface WireModelRegistry {
  readonly claude?: readonly WireModelRegistryEntry[];
  readonly codex?: readonly WireModelRegistryEntry[];
  readonly ollama?: readonly WireModelRegistryEntry[];
  readonly cursor?: readonly WireModelRegistryEntry[];
  readonly copilot?: readonly WireModelRegistryEntry[];
  readonly antigravity?: readonly WireModelRegistryEntry[];
  readonly opencode?: readonly WireModelRegistryEntry[];
  readonly aiGatewayModels?: readonly {
    readonly id: string;
    readonly recommendedHarness: string;
  }[];
  readonly agents?: readonly {
    readonly id: string;
    readonly baseModel: string;
  }[];
  readonly aliases?: Readonly<Record<string, string>>;
}

export interface WireCreatedWorkEntry {
  readonly entry: { readonly id: string };
}

export interface WireWorkEntry {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly lastMessageAt?: string;
  readonly providerType?: string;
  readonly hasActiveChat?: boolean;
  readonly unreadChats?: readonly { readonly chatId: string }[];
}

export interface WireWorkEntryList {
  readonly entries: readonly WireWorkEntry[];
}

export interface WireChatSendResult {
  readonly disposition?: string;
  readonly refusedAuthDependencies?: unknown;
  readonly refusedSend?: unknown;
}

export interface WireResolvedInvocable {
  readonly insertText: string;
  readonly invocationKey: string;
  readonly enable?: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly tabId: string;
    readonly pluginSelections: Readonly<Record<string, unknown>>;
    readonly expectedPluginSelections: Readonly<Record<string, unknown>>;
  };
}

export interface WireAppAdvisorToolRequest {
  readonly requestId: string;
  readonly kind: string;
  readonly chatId?: string;
  readonly question?: Readonly<Record<string, unknown>>;
  readonly originChatTabId?: string;
  readonly payload?: unknown;
}

export interface WireAppAdvisorToolCancellation {
  readonly requestId: string;
  readonly originChatId?: string;
}

export interface WireWatcherDeleteResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface WireScriptRunLog {
  readonly lines: readonly string[];
}

export interface WireHookPauseResult {
  readonly ok: boolean;
  readonly pausedHookKeys?: readonly string[];
  readonly error?: string;
}

export interface WireSettingsPatchResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly instructionsRevision?: string;
  readonly error?: string;
}

export interface WireIpcResult<T> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
}

export interface WirePipelineInfo {
  readonly id: string;
  readonly filePath?: string;
}

export interface WirePipelineData {
  readonly content: string;
}

export interface WireCreatedWorktree {
  readonly setupPhase?: 'git-pending' | 'git-ready';
  readonly id: string;
  readonly branchName: string;
  readonly needsRepair?: boolean;
}

export interface WireWorktreeRepoEntry {
  readonly repoId: string;
  readonly repoName: string;
}

export interface WireCommitAndPushResponse {
  readonly failedRepos: readonly {
    readonly repoName: string;
    readonly error: string;
  }[];
  readonly agentResolutionRepos: readonly {
    readonly repoName: string;
    readonly kind: string;
  }[];
}

export interface WireTurnFeedbackRated {
  readonly feedbackId?: string;
}

export interface WireAddedWorkspace {
  readonly id: string;
  readonly scriptActionsOperationId?: string;
}

export interface WirePreferences {
  readonly __error?: unknown;
  readonly onboardingTipsDismissed?: unknown;
  readonly suggestions?: unknown;
  readonly [field: string]: unknown;
}
