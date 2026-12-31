import type { ChatModel } from '../chat-models';
import type { ModelDefaultsByProvider, PreferencesData } from './types';

export type ModelFallbackRow =
  | 'defaultModel'
  | 'smallTasks'
  | 'codeReview'
  | 'gitWriting'
  | 'orchestrator'
  | 'defaultBot'
  | 'workflowMonitor';

export type ModelFallbackStatus = 'unavailable' | 'checking';

export type ModelFallbackKey =
  | keyof PreferencesData
  | `defaultWorktreeModelByProvider.${keyof ModelDefaultsByProvider}`;

export interface ModelPreferenceFallback {
  readonly key: ModelFallbackKey;
  readonly row: ModelFallbackRow;
  readonly storedModel: ChatModel;
  readonly inUseModel: ChatModel | null;
  readonly status: ModelFallbackStatus;
}

export interface ModelSourceHydration {
  readonly modelRegistry: boolean;
  readonly gatewayCatalog: boolean;
  readonly ollama: boolean;
  readonly agentModels: boolean;
}
