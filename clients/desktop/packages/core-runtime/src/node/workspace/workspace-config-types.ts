import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type { ConfiguredPromptReference } from '@canopy/protocol/configured-prompt-references';
import type {
  IssueTrackerConnection,
  McpScopeFillsByAccount,
} from '@canopy/protocol/canopy-core';
import type { CloudProjectBinding } from '@canopy/protocol/project-identity';
import type { WorkspacePlanDetectionConfig } from '@canopy/protocol/plan-detection';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import type { SidebarSortMode } from '@canopy/protocol/preferences';
import type {
  CommandShellDefinition,
  ScriptOverrides,
} from '@canopy/protocol/scripts';
import type { ProjectStartPage } from '@canopy/protocol/start-page';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type { WorkspaceTemplateStarterPrompt } from '@canopy/protocol/workspace-templates';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
export type { WorkspaceType } from '@canopy/protocol/workspace-type';

export interface WorkspaceOwnerBinding {
  type: 'organization';
  organizationId: string;
  projectId: string;
  instanceId: string;
  bindingGeneration: number;
}

export interface WorkspaceOwnershipTransfer {
  version: 1;
  previousOwner: { type: 'personal' };
  organizationId: string;
  projectId: string;
  convertedAt: string;
  movedBackAt?: string;
}

export interface CommandHookAction {
  type: 'command';
  command: string;
  shell?: CommandShellDefinition;
  interactive?: true;
}

export interface ChatHookAction {
  type: 'chat';
  prompt: string;
  executionContext?: string;
  localExecutionContextOverlay?: boolean;
  promptReferences?: ConfiguredPromptReference[];
  planMode?: boolean;
  localPluginSelectionOverlay?: boolean;
  localPluginSelectionOverlayKey?: string;
  model?: ChatModel;
  modelConfig?: AgentModelConfig;
  thinking?: ThinkingLevel;
  codexFastMode?: boolean;
  approvalMode?: ApprovalMode;
  'if-command'?: string;
  plugins?: ShareablePluginRef[];
  pluginSelections?: ChatTabPluginSelections;
  allowChatConcurrency?: boolean;
  autoArchive?: boolean;
}

export type PipelineHookSource = 'bundled' | 'local' | 'project' | 'curated';

export interface PipelineHookAction {
  executionContext?: string;
  localExecutionContextOverlay?: boolean;
  type: 'pipeline';
  source: PipelineHookSource;
  id: string;
  inputs?: Record<string, string>;
  modelConfig?: Pick<AgentModelConfig, 'speed' | 'fastMode'>;
  codexFastMode?: boolean;
  allowPipelineConcurrency?: boolean;
}

export type HookAction =
  | CommandHookAction
  | ChatHookAction
  | PipelineHookAction;

export type HookValue = HookAction[] | null;

export type HookOverrides = Record<string, HookValue>;

export type HookInputMap = Record<string, HookAction[] | null | undefined>;

export interface WorkspaceRepoData {
  id: string;
  name: string;
  repoPath: string;
  source?: 'local' | 'manifest';
  manifestUrl?: string;
  scripts?: ScriptOverrides;
  effectiveScripts?: ScriptOverrides;
  hooks?: HookOverrides;
  effectiveHooks?: HookOverrides;
}

export interface WorkspaceDetachedOwner {
  version: 1;
  owner: WorkspaceOwnerBinding;
  reason: 'organization-access-lost';
  detachedAt: string;
}

export interface WorkspaceConfigFile {
  privateMemory?: boolean;
  privateMemoryManagedBy?: 'organization';
  personalCatalogId?: string;
  cloudBinding?: CloudProjectBinding;
  version: 1;
  type: WorkspaceType;
  owner?: WorkspaceOwnerBinding;
  ownershipTransfer?: WorkspaceOwnershipTransfer;
  detachedOwner?: WorkspaceDetachedOwner;
  repoPath?: string;
  repos: WorkspaceRepoData[];
  itemSortMode?: SidebarSortMode;
  externalPath?: string;
  worktreeCheckoutRoot?: 'worktrees.noindex';
  cowork?: CoworkWorkspaceSettings;
  defaultPluginSelections?: ChatTabPluginSelections;
  sharedTemplateExternalId?: string;
  sharedTemplatePublicationKey?: string;
  sharedTemplateContentHash?: string;
  installedFromTemplateExternalId?: string;
  installedFromTemplateContentHash?: string;
  seededFromBlueprintExternalId?: string;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  mcpScopeFills?: McpScopeFillsByAccount;
  sourceRepoPath?: string;
  scripts?: ScriptOverrides;
  hooks?: HookOverrides;
  suppressedRepoIds?: string[];
  alwaysShow?: boolean;
  recommendedPluginOptOutKeys?: string[];
  temporary?: boolean;
  temporarySourceWorkspaceIds?: string[];
  temporaryRepoIdentityKeys?: string[];
  planDetection?: WorkspacePlanDetectionConfig;
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
  startPage?: ProjectStartPage | null;
  issueTracker?: IssueTrackerConnection;
}

export interface StandaloneProjectPreset {
  id: string;
  name: string;
  pluginSelections: ChatTabPluginSelections;
}

export interface CoworkWorkspaceSettings {
  createdAt?: string;
  description?: string;
  defaultModel?: string;
  defaultPresetId?: string;
  presets?: StandaloneProjectPreset[];
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
  starterPrompts?: WorkspaceTemplateStarterPrompt[];
  startPage?: ProjectStartPage;
}
