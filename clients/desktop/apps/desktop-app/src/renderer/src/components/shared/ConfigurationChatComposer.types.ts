import type {
  AgentModelConfig,
  ApprovalMode,
  ChatModel,
  ChatTabPluginSelections,
  RepoFileIndex,
  WorktreeDiscovery,
} from '@canopy/desktop-shared/types';
import type { ConfiguredPromptReference } from '@canopy/protocol/configured-prompt-references';
import type { ShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import type { ConfigurationComposerContext } from '@/lib/configurationComposerTargets';
import type { CodexSpeedRouteContext } from '@canopy/execution-engine/types/codex-speed-capabilities';

export interface ConfigurationChatComposerValue {
  prompt: string;
  promptReferences?: ConfiguredPromptReference[];
  model?: ChatModel;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  pluginSelections?: ChatTabPluginSelections;
  plugins?: ShareablePluginRef[];
}

export interface ConfigurationComposerVariable {
  name: string;
  token: string;
  description?: string;
  disabledReason?: string;
}

export interface ConfigurationChatComposerProps {
  editorId: string;
  draftGeneration?: number;
  value: ConfigurationChatComposerValue;
  onChange: (next: ConfigurationChatComposerValue) => void;
  context: ConfigurationComposerContext;
  selectionMode: 'local' | 'source';
  dataTestId: string;
  effectiveModel?: ChatModel;
  effectiveModelConfig?: AgentModelConfig;
  effectivePlanMode?: boolean;
  effectiveApprovalMode?: ApprovalMode;
  inheritedSelections?: ChatTabPluginSelections;
  executionHarness?: 'claude' | 'codex';
  speedRouteContext?: CodexSpeedRouteContext;
  speedRouteModelSelection?: 'explicit' | 'auto';
  variables?: readonly ConfigurationComposerVariable[];
  disabled?: boolean;
  readOnly?: boolean;
  onPendingChange?: (pending: boolean) => void;
  onValidityChange?: (state: {
    valid: boolean;
    reason?: string;
    hasUncommittedEdit: boolean;
  }) => void;
  onOpenPlugins?: () => void;
  loadAdvisorEnvironment?: (request: {
    providerType?: 'claude' | 'codex';
    pluginSelections?: ChatTabPluginSelections;
  }) => Promise<{
    discovery: WorktreeDiscovery | null;
    repos: RepoFileIndex[];
  }>;
}
