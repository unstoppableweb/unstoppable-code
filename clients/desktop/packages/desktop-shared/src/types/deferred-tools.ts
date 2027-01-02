import { DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/agent-transcript';
import type { ChatTabPluginSelections } from '../types';
import type { DeferredToolsReloadState } from '@canopy/agent-transcript/chat-state/deferred-tools';
export {
  DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE,
  DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE,
} from '@canopy/protocol/deferred-tools-reload';
export type { DeferredToolsReloadState } from '@canopy/agent-transcript/chat-state/deferred-tools';

export type DeferredResourceKind = 'skill' | 'plugin' | 'mcp';

export type DeferredToolProvider =
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'copilot'
  | 'opencode'
  | 'antigravity';

export interface DeferredToolSearchQuery {
  text: string;
  kinds?: DeferredResourceKind[];
  limit?: number;
}

export interface SearchDeferredToolsInput {
  queries: DeferredToolSearchQuery[];
}

export type DeferredToolMatchStatus = 'available' | 'already_enabled';

export interface DeferredPluginMemberMatch {
  kind: 'skill' | 'command';
  name: string;
  description: string;
}

export interface DeferredToolMatch {
  ref: string;
  kind: DeferredResourceKind;
  name: string;
  description: string;
  sourceLabel?: string;
  status: DeferredToolMatchStatus;
  reason?: string;
  matchedMembers?: DeferredPluginMemberMatch[];
}

export interface DeferredToolSearchQueryResult {
  query: string;
  matches: DeferredToolMatch[];
  unsupportedMatches?: number;
  unsupported?: { kind: DeferredResourceKind; name: string; reason: string }[];
}

export interface DeferredToolSearchResult {
  provider: DeferredToolProvider;
  results: DeferredToolSearchQueryResult[];
}

export interface LoadDeferredToolsItem {
  ref: string;
}

export interface LoadDeferredToolsInput {
  items: LoadDeferredToolsItem[];
}

export interface DeferredResourceSummary {
  ref: string;
  kind: DeferredResourceKind;
  name: string;
  sourceLabel?: string;
}

export type LoadDeferredToolRejectionCode =
  | 'invalid_ref'
  | 'not_found'
  | 'already_enabled'
  | 'unsupported'
  | 'disabled'
  | 'missing_tool_call_id'
  | 'reload_in_progress'
  | 'reload_limit';

export interface LoadDeferredToolRejection {
  ref: string;
  code: LoadDeferredToolRejectionCode;
  message: string;
}

export type LoadDeferredToolsStatus = 'success' | 'partial_success' | 'error';

export interface LoadDeferredToolsResult {
  status: LoadDeferredToolsStatus;
  willEnable: DeferredResourceSummary[];
  rejected: LoadDeferredToolRejection[];
}

export { DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE };

export function buildDeferredToolsReloadContinuation(): string {
  return DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE;
}

export type DeferredToolsSelectionBucket =
  | 'skillRefs'
  | 'pluginRefs'
  | 'mcpServerRefs';

export const DEFERRED_RESOURCE_KIND_TO_SELECTION_BUCKET = {
  skill: 'skillRefs',
  plugin: 'pluginRefs',
  mcp: 'mcpServerRefs',
} as const satisfies Record<DeferredResourceKind, DeferredToolsSelectionBucket>;

export interface DeferredToolsReloadAdditions {
  skillRefs: ChatTabPluginSelections['skillRefs'];
  pluginRefs: ChatTabPluginSelections['pluginRefs'];
  mcpServerRefs: NonNullable<ChatTabPluginSelections['mcpServerRefs']>;
}

export type DeferredToolsReloadFailureOutcome =
  | 'rejected'
  | 'cancelled'
  | 'enable_failed'
  | 'resume_failed';

export type DeferredToolsReloadLifecycle =
  | { kind: 'state'; state: DeferredToolsReloadState }
  | { kind: 'outcome'; outcome: DeferredToolsReloadFailureOutcome };

export function isTerminalDeferredToolsReloadLifecycle(
  lifecycle: DeferredToolsReloadLifecycle,
): boolean {
  return (
    lifecycle.kind === 'outcome' ||
    (lifecycle.kind === 'state' && lifecycle.state === 'completed')
  );
}

export interface DeferredToolsReloadScopeKey {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface DeferredToolsReloadError {
  outcome: DeferredToolsReloadFailureOutcome;
  message: string;
}

export type DeferredToolsReloadRejectCode =
  | 'reload_in_progress'
  | 'stale_request'
  | 'unknown_request'
  | 'invalid_request';

export interface DeferredToolsReloadResumeSettings {
  sdkSessionId?: string;
  providerType?: AgentProviderType;
  interfaceMode?: ChatInterfaceMode;
  pluginSelections?: ChatTabPluginSelections;
}

export interface DeferredToolsReloadRequestBase {
  scope: DeferredToolsReloadScopeKey;
  requestId: string;
  toolCallId: string;
}

export interface DeferredToolsReloadBeginRequest extends DeferredToolsReloadRequestBase {
  additions: DeferredToolsReloadAdditions;
  enabledResources: DeferredResourceSummary[];
}

export interface DeferredToolsReloadFinishRequest extends DeferredToolsReloadRequestBase {
  userMessageId: string;
  resume: DeferredToolsReloadResumeSettings;
  continuationText: string;
}

export interface DeferredToolsReloadCancelRequest extends DeferredToolsReloadRequestBase {
  reason?: string;
}

export interface DeferredToolsReloadAck {
  requestId: string;
  accepted: boolean;
  lifecycle: DeferredToolsReloadLifecycle;
  rejection?: {
    code: DeferredToolsReloadRejectCode;
    message: string;
  };
}

export interface DeferredToolsReloadEvent {
  scope: DeferredToolsReloadScopeKey;
  requestId: string;
  toolCallId: string;
  lifecycle: DeferredToolsReloadLifecycle;
  enabledResources?: DeferredResourceSummary[];
  additions?: DeferredToolsReloadAdditions;
  error?: DeferredToolsReloadError;
  sdkSessionId?: string;
}
