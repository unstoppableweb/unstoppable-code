import { AGENT_MODEL_PREFIX } from '@canopy/protocol/agents';
import {
  WORKER_AGENT_PROVIDER_IDS,
  type WorkerAgentProviderId,
  type WorkerAgentTurnCredentialRoute,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import type { DaemonProviderHarness } from './agent-provider-turn-harness';
import { isOllamaModel } from './preference-model-facts';

export type UnbilledProvider = DaemonProviderHarness | 'ollama';
export type TurnPayer =
  | WorkerAgentTurnCredentialRoute
  | { readonly unbilledProvider: UnbilledProvider };

export function isOllamaTurn({
  model,
}: Pick<WorkerAgentTurnRunParams, 'model'>): boolean {
  return model !== null && isOllamaModel(model);
}

export const runsLocalModel = (model: string | null | undefined): boolean =>
  typeof model === 'string' && isOllamaModel(model) && !model.includes('@');

export function runsOnOllama(
  savedProvider: unknown,
  model: string | null,
): boolean {
  return (
    isOllamaTurn({ model }) ||
    (savedProvider === 'ollama' &&
      model?.startsWith(AGENT_MODEL_PREFIX) === true)
  );
}

export function storedAgent(
  tab:
    | {
        readonly providerType?: string;
        readonly executionHarness?: string;
        readonly model?: string;
      }
    | undefined,
): string | undefined {
  const provider =
    tab?.providerType ??
    (isOllamaTurn({ model: tab?.model ?? null }) ? 'ollama' : undefined);
  return provider === 'ollama' ? tab?.executionHarness : provider;
}

export function daemonTurnProvider(
  params: Pick<WorkerAgentTurnRunParams, 'model' | 'providerId'>,
): WorkerAgentProviderId | undefined {
  return isOllamaTurn(params)
    ? 'ollama'
    : WORKER_AGENT_PROVIDER_IDS.find((known) => known === params.providerId);
}
