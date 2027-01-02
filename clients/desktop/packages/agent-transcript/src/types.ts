import type {
  AntigravityVerification,
  SessionResumeFailure,
} from '@canopy/protocol/session-recovery';
import type {
  AutoResumeMetadata,
  ToolInterruption,
} from '@canopy/protocol/remote-control/shell';
export type {
  AutoResumeMetadata,
  AutoResumeReason,
  ToolInterruption,
  ToolInterruptionReason,
} from '@canopy/protocol/remote-control/shell';
import type { ApprovalSafetyDeniedInfo } from '@canopy/protocol/approvals';
import {
  isIssueSnapshotPromptKind,
  type IssueSnapshotPromptKind,
} from '@canopy/protocol/issue-trackers';
import type { OpenCodeReportedUsage } from '@canopy/protocol/remote-control/shell';
import type { ReportedTurnUsage } from '@canopy/protocol/remote-control/shell';
import type { AgentArtifactReceiptV1 } from '@canopy/protocol/agent-artifacts';
import type {
  AgentDelegationSnapshot,
  DelegationMessageAuthor,
} from '@canopy/protocol/delegation';
import type { PersistedToolOutputReference } from '@canopy/protocol/canopy-core/core';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { ClaudeAiCreditsFallbackErrorCode } from '@canopy/protocol/llm-gateway';
import type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/protocol/agent-providers';
import type { CursorReportedUsage } from './lib/cursor-usage';

import type {
  AuthDependencyFailure,
  CodexAccountModelAccessFailure,
} from '@canopy/protocol/auth-recovery';
import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';
export type {
  ChatAgentSentInfo,
  ChatWatcherFiredInfo,
} from '@canopy/protocol/remote-control/shell';

export type { ChatModel } from '@canopy/protocol/chat-models';

export type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/protocol/agent-providers';

export interface FileReference {
  displayPath: string;
  absolutePath: string;
  repoName?: string;
  kind?: string;
  textStart?: number;
}

export const CHAT_ATTACHMENT_PROMPT_KINDS = [
  'in-app-browser-resource',
  'linear-ticket',
] as const;

export type ChatAttachmentPromptKind =
  | (typeof CHAT_ATTACHMENT_PROMPT_KINDS)[number]
  | IssueSnapshotPromptKind;

export function isChatAttachmentPromptKind(
  value: unknown,
): value is ChatAttachmentPromptKind {
  return (
    CHAT_ATTACHMENT_PROMPT_KINDS.some((kind) => kind === value) ||
    isIssueSnapshotPromptKind(value)
  );
}

export interface ChatAttachmentPromptContext {
  attachmentPath: string;
  promptKind: ChatAttachmentPromptKind;
}

export type ChangedFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'unmerged'
  | 'type-changed'
  | 'untracked'
  | 'unknown';

export interface ChangedFileInfo {
  path: string;
  status: ChangedFileStatus;
  insertions: number;
  deletions: number;
  previousPath?: string;
  repoId?: string;
  repoName?: string;
}

export interface TurnDiffTreeRef {
  startTree: string;
  endTree: string;
  repoId?: string;
  startHeadCommitSha?: string;
}

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface ChatTabUsage {
  reportedTurnUsage?: ReportedTurnUsage | null;
  opencodeReportedUsage?: OpenCodeReportedUsage;
  cursorReportedUsage?: CursorReportedUsage;
  contextTokens: number;
  contextWindow: number;
  maxOutputTokens: number;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  durationMs: number;
  durationApiMs: number;
  numTurns: number;
  model: string;
}

export interface AgentUsage {
  contextTokens: number;
  contextWindow: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  apiCalls: number;
  toolUses: number;
  durationMs: number;
  model: string;
}

export interface LlmProviderUsageLimitBannerState {
  provider: 'claude' | 'codex';
  message: string;
  detectedAt: number;
  requestId?: string;
  dismissKey: string;
  resetsAt?: number;
  interruptedTurnId?: string;
}

export interface AiCreditsNoBillingSourceState {
  provider: 'claude' | 'codex';
  detectedAt: number;
  userMessageId?: string;
  signInResolves?: true;
  billingOwner?: string;
  stamped?: true;
}

export interface AiCreditsRefusedInput {
  userMessageId: string;
  provider: 'claude' | 'codex';
  detectedAt: number;
  signInResolves?: true;
  billingOwner?: string;
}

export const AI_CREDITS_REFUSED_INPUTS_MAX = 16;

export interface CodexAgentState {
  status: string;
  message?: string | null;
}

export interface CodexAgentReceiver {
  nickname?: string;
  role?: string;
  agentPath?: string;
  model?: string;
  reasoningEffort?: string;
}

export interface CodexAgentReceiverTimes {
  startedAt?: number;
  settledAt?: number;
}

export interface DelegatedAgentCallBlock extends AgentDelegationSnapshot {
  type: 'delegated_agent_call';
  agentBlockId: string;
  runGeneration: number;
  sequence: number;
  parentHarnessId: string;
  parentTurnId: string;
  parentToolCallId: string;
  createdAt: number;
  selectedModelId: string;
  runtimeModelId: string;
  targetHarnessId: string;
  requestedThinkingLevel?: StandardThinkingLevel;
  effectiveThinkingLevel?: StandardThinkingLevel;
  description: string;
  prompt: string;
  executionMode: 'foreground' | 'background';
  transcriptStore?: 'chat-log-v1' | 'chat-stream-v2';
  streamRevision?: number;
  partialTextRef?: PersistedToolOutputReference;
  finalTextRef?: PersistedToolOutputReference;
}

export interface CodexAgentCallBlock {
  type: 'codex_agent_call';
  agentBlockId: string;
  callId: string;
  tool: string;
  status: string;
  senderThreadId: string;
  receiverThreadIds: string[];
  prompt: string;
  model?: string;
  reasoningEffort?: string;
  agentsStates: Record<string, CodexAgentState>;
  receiverAgents?: Record<string, CodexAgentReceiver>;
  receiverTimes?: Record<string, CodexAgentReceiverTimes>;
}

export interface CompactionInfoBlock {
  type: 'compaction_info';
  timestamp: number;
  provider: AgentProviderType;
  interfaceMode: ChatInterfaceMode;
  sessionId?: string;
  reason?: string;
  summary?: string;
  transcriptPath?: string;
  sourceEventId?: string;
}

export interface ClaudeTerminalSyncWarningBlock {
  type: 'claude_terminal_sync_warning';
  timestamp: number;
  message?: string;
}

export interface SessionRestartInfoBlock {
  type: 'session_restart_info';
  timestamp: number;
  provider?: AgentProviderType;
}

export const CANOPY_SESSION_RESTART_EVENT_TYPE = 'canopy_session_restart';

export const CANOPY_ACCOUNT_PROXY_SWITCH_EVENT_TYPE =
  'canopy_account_proxy_switch';

export interface VoiceTurnBlock {
  type: 'voice_turn';
  speaker: 'user' | 'agent';
  text: string;
  timestamp: number;
  sessionId: string;
  handoffId?: string;
}

export interface LiveShareCommentBlock {
  type: 'live_share_comment';
  commentId: string;
  authorName: string;
  authorRemoved: boolean;
  own: boolean;
  body: string;
  timestamp: number;
  anchorMessageId: string | null;
  replyExcerpt: string | null;
  byOwner?: boolean;
  continued?: boolean;
}

export interface LiveSharePresenceBlock {
  type: 'live_share_presence';
  lineId: string;
  text: string;
  timestamp: number;
}

export interface AccountProxySwitchBlock {
  type: 'account_proxy_switch';
  timestamp: number;
  account: string;
  previousAccount?: string;
  previousAtLimit?: boolean;
  provider?: string;
  sourceEventId?: string;
}

export const CANOPY_CLAUDE_MODS_SKIPPED_EVENT_TYPE =
  'canopy_claude_mods_skipped';

export type ClaudeModSkippedReason =
  | 'not-admitted'
  | 'digest-changed'
  | 'kill-switch'
  | 'authority-unreadable'
  | 'inspection-failed'
  | 'install-list-unreadable'
  | 'projection-failed';

export interface ClaudeModsSkippedEntry {
  pluginId: string;
  reason: ClaudeModSkippedReason;
}

export interface ClaudeModsSkippedBlock {
  type: 'claude_mods_skipped';
  timestamp: number;
  mods: ClaudeModsSkippedEntry[];
  sourceEventId?: string;
}

export type PersistedChatBlock =
  | {
      type: 'mcp_activation';
      record: unknown;
    }
  | {
      type: 'text';
      text: string;
      textRef?: PersistedToolOutputReference;
      steering?: { startsTurn: boolean; rootUserMessageId?: string };
      asyncQuestion?: {
        requestId: string;
        questions: Array<{ title: string; options: string[] | null }>;
      };
      asyncQuestionAnswer?: {
        requestId: string;
        startsTurn: boolean;
        answers: Array<{
          question: string;
          selectedOptions: string[];
          freeformText?: string;
        }>;
      };
      verbatim?: boolean;
      botDecisionOverride?: {
        toolUseId: string;
        kind: 'undo' | 'dont-repeat';
      };
      botModeChange?: {
        mode: string | null;
        sequence: number;
      };
      authFailure?: AuthDependencyFailure;
      authFailures?: AuthDependencyFailure[];
      errorCode?: ClaudeAiCreditsFallbackErrorCode;
      providerErrorDetails?: string;
      sessionResumeFailure?: SessionResumeFailure;
      antigravityVerification?: AntigravityVerification;
      modelAccessFailure?: CodexAccountModelAccessFailure;
    }
  | { type: 'file_references'; references: FileReference[] }
  | {
      type: 'image';
      path: string;
      dataUrl?: string;
      alt: string;
    }
  | {
      type: 'thinking';
      text: string;
      textRef?: PersistedToolOutputReference;
    }
  | {
      type: 'tool_use';
      toolUseId: string;
      toolName: string;
      input: string;
      inputRef?: PersistedToolOutputReference;
      display?: { toolName: string; input: string };
    }
  | {
      type: 'tool_result';
      interruption?: ToolInterruption;
      toolUseId: string;
      toolName: string;
      output: string;
      isError: boolean;
      agentArtifacts?: AgentArtifactReceiptV1[];
      outputTruncated?: true;
      fullOutputRef?: PersistedToolOutputReference;
      visualRef?: PersistedVisualReference;
      authFailure?: AuthDependencyFailure;
      authFailures?: AuthDependencyFailure[];
    }
  | {
      type: 'turn_timer';
      turnId?: string;
      userMessageId?: string;
      spawnedBy?: {
        taskId?: string;
        toolUseId?: string;
        event?: true;
        scheduled?: true;
        toolsLoaded?: true;
        peerMessage?: true;
      };
      startedAt?: number;
      pausedAt?: number | null;
      resumedAt?: number | null;
      pauseOwnerIds?: string[];
      accumulatedPausedDurationMs?: number;
      completedAt: number | null;
      outcome?: 'completed' | 'cancelled' | 'failed';
    }
  | {
      type: 'wake_boundary';
      turnId: string;
      taskLabel?: string;
      spawningUserMessageId?: string;
      spawningToolUseId?: string;
      taskEvent?: true;
      scheduled?: true;
      toolsLoaded?: true;
      peerMessage?: true;
    }
  | { type: 'hook_info'; triggerName: string; timestamp: number }
  | { type: 'automation_info'; activityName?: string; timestamp: number }
  | VoiceTurnBlock
  | LiveShareCommentBlock
  | LiveSharePresenceBlock
  | CompactionInfoBlock
  | ClaudeTerminalSyncWarningBlock
  | SessionRestartInfoBlock
  | AccountProxySwitchBlock
  | ClaudeModsSkippedBlock
  | {
      type: 'rebase_resolution_info';
      kind: 'rebase_conflict' | 'stash_pop_conflict';
      repoName: string;
      branchName: string;
      timestamp: number;
    }
  | {
      type: 'builtin_gh_chat_info';
      kind:
        | 'merge_conflict'
        | 'review_comment_triage'
        | 'ci_check_fix'
        | 'merge_queue';
      repoName?: string;
      branchName?: string;
      timestamp: number;
    }
  | { type: 'pending_setup_info'; timestamp: number }
  | {
      type: 'approval_resolution_info';
      timestamp: number;
      resolvedBy: 'mode-change';
      mode: 'ask' | 'auto' | 'full-access';
      previousMode?: 'ask' | 'auto' | 'full-access';
      titles: string[];
    }
  | ApprovalSafetyDeniedInfo
  | {
      type: 'revert_info';
      timestamp: number;
      revertedFromMessageId: string;
      revertedFromTimestamp: number;
      files: ChangedFileInfo[];
      totalInsertions: number;
      totalDeletions: number;
      treeRefs?: TurnDiffTreeRef[];
      attachmentPath?: string;
    }
  | CodexAgentCallBlock
  | DelegatedAgentCallBlock;

export type { PersistedToolOutputReference };

export interface PersistedVisualReference {
  version: 1;
  visualId: string;
  artifactId: string;
  byteLength: number;
  sha256: string;
  mediaType: 'text/html';
  title: string;
  maxHeight: number;
  heights?: ReadonlyArray<readonly [number, number]>;
}

export type PersistedUserMessageSource =
  | 'human'
  | 'auto_resume'
  | 'agent'
  | 'hook'
  | 'watcher'
  | 'deferred_tools_reload'
  | 'immediate_turn_restart';

export interface PersistedChatMessage {
  hidden?: boolean;
  cancelled?: true;
  silent?: true;
  silentInput?: 'person' | 'background';
  contextProjectId?: string;
  id: string;
  role: 'user' | 'assistant' | 'system';
  blocks: PersistedChatBlock[];
  timestamp: number;
  userMessageSource?: PersistedUserMessageSource;
  handoffPending?: true;
  autoResume?: AutoResumeMetadata;
  agentSent?: AgentSentInfo;
  remoteInput?: true;
  writtenByPerson?: true;
  scopedCaller?: true;
  voiceHandoff?: true;
  continuesAutomated?: true;
  botModeOrigins?: StoredBotModeOrigins;
  botModeOriginsUnrecorded?: true;
  parentToolUseId?: string;
  parentBlockId?: string;
  delegationSequence?: number;
  delegationAuthor?: DelegationMessageAuthor;
  delegationDelivery?: 'follow_up' | 'steer';
  delegationSegment?: string;
  codexThreadId?: string;
  codexTurnId?: string;
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  inputMode?: 'typed' | 'voice';
  watcherFired?: ChatWatcherFiredInfo;
  claudeUuid?: string;
  blocksRef?: TranscriptBlocksReference;
  blocksOmitted?: { blockCount: number };
}

export interface TranscriptBlocksReference {
  version: 1;
  manifest: PersistedToolOutputReference;
  blockCount: number;
}

export function isVisiblePersistedChatMessage(
  message: PersistedChatMessage,
): boolean {
  return message.hidden !== true;
}
