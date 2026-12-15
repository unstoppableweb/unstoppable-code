/**
 * `@canopy/agent-transcript` — browser-safe, protocol-only home for the agent
 * transcript types, the provider-JSONL parser, and the Portal chat projection.
 *
 * Shared by the desktop app (renderer transcript parser, desktop-shared portal
 * projection, both of which re-export from here) and the hosted web run viewer
 * (`apps/web`, which cannot import `@canopy/desktop-shared`). Keep this package
 * free of Node, Electron, Prisma, Next, React, and Zustand imports; it may
 * depend only on `@canopy/protocol` wire types.
 */
export * from './types';
export * from './lib/delegation-transcript';
export * from './lib/delegation-card-snapshot';
export * from './lib/delegation-stream-projection';
export * from './lib/delegation-live-preview';
export * from './lib/claude-mods-skipped';
export * from './lib/transcript-parser';
export * from './lib/claude-content-normalizers';
export { claudeLaunchedAgentId } from './lib/claude-agent-id';
export {
  codexNeutralItemBlocks,
  type CodexNeutralItem,
  type CodexNeutralItemEventType,
} from './lib/codex-neutral-item';
export * from './lib/todo-parser';
export * from './lib/codex-dynamic-tool-results';
export * from './lib/codex-mcp-tool-results';
export * from './lib/provider-errors';
export * from './lib/epoch-ms';
export * from './lib/auth-failure-attach';
export * from './lib/memory-citation';
export * from './lib/handoff-summary';
export * from './lib/provider-switch-seed';
export * from './lib/message-sanitization';
export {
  isVisiblePartShown,
  subagentPromptAuthoredText,
  subordinateSteeringRequest,
  visibleMessageParts,
  type VisibleMessagePart,
} from './lib/hidden-message-content';
export * from './lib/transcript-fingerprint';
export {
  SUBAGENT_KINDS,
  autoSubagentLevelCount,
  buildSubagentTree,
  countSubagentsByFilter,
  countsAsSubagent,
  formatSubagentReference,
  isLiveSubagentStatus,
  isNativeSubagentKind,
  isSubagentChatKind,
  isSubagentGroupKind,
  liveSubagentNodes,
  managedSubagentInputFromBlock,
  matchesSubagentFilter,
  nativeSubagentInterruptSupported,
  parseSubagentReference,
  parseWorkflowAgentNodeId,
  projectSubagentSkipEdges,
  projectSubagentTree,
  subagentAncestors,
  subagentDescendants,
  subagentRecipients,
  windowSubagentTree,
  withSubagentReference,
  workflowAgentNodeId,
  workflowPhaseNodeId,
  workflowRunNodeId,
  type ClaudeNativeSubagentInput,
  type CodexNativeCallInput,
  type ManagedSubagentInput,
  type NativeSubagentKind,
  type ProjectedSubagentMatch,
  type ProjectedSubagentNode,
  type ProjectedSubagentPath,
  type ProjectedSubagentTree,
  type SubagentChatKind,
  type SubagentGroupKind,
  type SubagentKind,
  type SubagentLevelsSetting,
  type SubagentNode,
  type SubagentRecipient,
  type SubagentReference,
  type SubagentRun,
  type SubagentSkipEdgeNode,
  type SubagentSkipEdgeProjection,
  type SubagentStatus,
  type SubagentStatusFilter,
  type SubagentTree,
  type SubagentTreeInput,
  type SubagentTreeWindow,
  type SubagentWindowItem,
  type SubagentWindowNode,
  type SubagentWindowStub,
  type SubagentWorkflowInfo,
  type WorkflowAgentInputState,
  type WorkflowAgentSubagentInput,
  type WorkflowRunSubagentInput,
} from './lib/subagent-tree';
export * from './lib/visual-ref';
export {
  buildRemoteControlSubagentChatTranscript,
  buildSubagentChatTranscript,
} from './lib/subagent-chat-transcript';
export type * from './lib/subagent-chat-transcript/types';
export {
  setTranscriptModelResolver,
  type TranscriptModelResolver,
} from './lib/model-resolver';
export * from './remote-control/persisted-chat-projection';
export { remoteControlPartHasVisual } from './remote-control/remote-control-part-visual';
export {
  remoteControlChatAttachmentPaths,
  remoteControlChatAttachmentIdForPath,
  remoteControlChatMessageAttachmentsFromPaths,
} from './remote-control/message-attachments';
export * from './lib/child-tool-liveness';
export * from './lib/usage-limit-resume-prompt';
