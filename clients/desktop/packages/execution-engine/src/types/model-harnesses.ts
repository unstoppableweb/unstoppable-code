import type { AiGatewayModelFamily } from '@canopy/protocol/ai-gateway-models';
import type { CodexConfig } from '../lib/codex-model-config';
import type { ModelHarness } from '@canopy/agent-transcript/chat-state/model-harnesses';
export type { ModelHarness } from '@canopy/agent-transcript/chat-state/model-harnesses';

export type ModelHarnessSource =
  | 'claude-managed'
  | 'codex-managed'
  | 'cursor-managed'
  | 'copilot-managed'
  | 'antigravity-managed'
  | 'opencode-managed'
  | 'ai-gateway'
  | 'ollama';

export interface ModelHarnessAssignment {
  modelId: string;
  source: ModelHarnessSource;
  harness: ModelHarness;
  defaultHarness: ModelHarness;
  configurable: boolean;
  overridden: boolean;
  availableHarnesses?: ModelHarness[];
  chatHarnesses?: ModelHarness[];
}

export interface ModelHarnessAssignmentSnapshot {
  revision: number;
  assignments: ModelHarnessAssignment[];
}

export interface ModelHarnessOverridesFile {
  version: 1;
  overrides: Record<string, ModelHarness>;
}

export interface ModelHarnessCatalog {
  claudeModels: readonly string[];
  codexModels: readonly string[];
  cursorModels?: readonly string[];
  copilotModels?: readonly string[];
  antigravityModels?: readonly string[];
  opencodeModels?: readonly string[];
  openCodeGatewayModels?: readonly string[];
  cursorModelMappings?: Readonly<Record<string, string>>;
  aiGatewayModels: ReadonlyArray<{
    id: string;
    recommendedHarness: ModelHarness;
  }>;
  ollamaModels: readonly string[];
  modelAliases?: Readonly<Record<string, string>>;
  agentBaseModels?: Readonly<Record<string, string>>;
}

export interface BuildModelHarnessAssignmentsInput {
  catalog: ModelHarnessCatalog;
  overrides?: Readonly<Record<string, ModelHarness>>;
  revision?: number;
}

export interface BuiltinModelCatalogPayload {
  version: 1;
  claudeModels: string[];
  codexModels: string[];
  policyModelIds?: Record<string, string>;
  ollamaModels: string[];
  aiGatewayModels: string[];
  gatewayRoutes: Array<{
    modelId: string;
    gatewayId: string;
    family: AiGatewayModelFamily;
    recommendedHarness: ModelHarness;
    gatewayOnly: boolean;
    contextWindow?: number;
    supportsPromptCaching?: boolean;
    supportedThinkingLevels?: string[];
    toolSchemaProfile?: 'standard' | 'flat';
  }>;
  modelAliases: Record<string, string>;
}

export interface SetModelHarnessAssignmentInput {
  modelId: string;
  harness: ModelHarness;
}

export interface ResetModelHarnessAssignmentInput {
  modelId: string;
}

export interface ModelHarnessInvocation {
  source: ModelHarnessSource;
  harness: ModelHarness;
  runtimeModel: string;
  aiCreditsRouted: boolean;
  modelGatewayRouted?: boolean;
  accountProxyRouted?: boolean;
  accountProxyConnectionId?: string;
  envOverride?: Record<string, string>;
  codexConfig?: CodexConfig;
}

export interface HarnessAssignmentsApi {
  load(): Promise<ModelHarnessAssignmentSnapshot>;
  set(
    input: SetModelHarnessAssignmentInput,
  ): Promise<ModelHarnessAssignmentSnapshot>;
  reset(
    input: ResetModelHarnessAssignmentInput,
  ): Promise<ModelHarnessAssignmentSnapshot>;
}
