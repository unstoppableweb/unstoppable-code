import type { ChatModel } from '../chat-models';
import type { ModelDefaultsByProvider, PreferencesData } from './types';

/**
 * The Settings, Models row a replaced choice belongs to (Settings redesign,
 * 2026-11-23). Memory is absent: local memory skips with a reason instead of
 * falling back.
 */
export type ModelFallbackRow =
  | 'defaultModel'
  | 'smallTasks'
  | 'codeReview'
  | 'gitWriting'
  | 'orchestrator'
  /** The Default Bot model (BOTS-26), shown only with Labs › Bots on. */
  | 'defaultBot'
  | 'workflowMonitor';

/**
 * `unavailable`: the model's source (model registry, gateway catalog, Ollama
 * discovery) has loaded and does not offer it. `checking`: that source has
 * not answered yet, so the model may still appear.
 */
export type ModelFallbackStatus = 'unavailable' | 'checking';

export type ModelFallbackKey =
  | keyof PreferencesData
  | `defaultWorktreeModelByProvider.${keyof ModelDefaultsByProvider}`;

/** A saved model choice this computer is replacing in the in-use preferences. */
export interface ModelPreferenceFallback {
  readonly key: ModelFallbackKey;
  readonly row: ModelFallbackRow;
  readonly storedModel: ChatModel;
  /** Null when the slot is left empty rather than given another model. */
  readonly inUseModel: ChatModel | null;
  readonly status: ModelFallbackStatus;
}

/** Whether each source of model facts has answered at least once. */
export interface ModelSourceHydration {
  readonly modelRegistry: boolean;
  readonly gatewayCatalog: boolean;
  readonly ollama: boolean;
  /** This account's custom Agent models (`agent_model_*`) have been read. */
  readonly agentModels: boolean;
}
