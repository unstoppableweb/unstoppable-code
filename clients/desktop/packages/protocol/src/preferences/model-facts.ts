import type { AgentProviderType } from '../agent-providers';
import type { ChatModel } from '../chat-models';
import type { ShortcutPlatform } from '../shortcuts';
import type { StandardThinkingLevel } from '../thinking';

export type PreferencesModelStatus = 'available' | 'unavailable' | 'unknown';

export type PreferencesModelHarness = Exclude<AgentProviderType, 'ollama'>;

export type PreferencesModelSource =
  | 'claude-managed'
  | 'codex-managed'
  | 'cursor-managed'
  | 'copilot-managed'
  | 'antigravity-managed'
  | 'opencode-managed'
  | 'ai-gateway'
  | 'ollama';

export interface PreferencesModelFacts {
  status(model: string): PreferencesModelStatus;
  resolveModelAlias(model: string): ChatModel;
  resolveKnownModel(model: string): ChatModel | undefined;
  executionHarness(model: ChatModel): PreferencesModelHarness | undefined;
  modelSource(model: ChatModel): PreferencesModelSource | undefined;
  provider(model: ChatModel): AgentProviderType | undefined;
  isOllamaModel(model: string): boolean;
  clampThinkingLevel(
    level: StandardThinkingLevel,
    model: ChatModel,
  ): StandardThinkingLevel;
  isGatewayRoutable(model: ChatModel): boolean;
  isNativePreferenceOption(model: ChatModel, includeOllama: boolean): boolean;
  ollamaEnabled(): boolean;
  shortcutPlatform(): ShortcutPlatform;
}
