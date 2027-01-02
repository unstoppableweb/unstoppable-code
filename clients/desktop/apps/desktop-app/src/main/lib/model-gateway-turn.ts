import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { getModelSource } from '@canopy/desktop-shared/types';
import { checkModelGatewayRoute } from './model-gateway-state';
import { isModelBlockedByStoredPolicy } from './model-policy-state';
import {
  ModelGatewayRefusedError,
  type ModelGatewayRefusalStage,
} from './model-gateway-refusal';

function routedByAiCredits(
  modelId: string | undefined,
  providerType: string | undefined,
): boolean {
  return (
    (providerType === 'claude' || providerType === 'codex') &&
    (modelId === undefined || getModelSource(modelId) !== 'ollama')
  );
}

export async function assertTurnModelGatewayRoute(
  modelId: string | undefined,
  providerType: string | undefined,
  owner: WorkOwner | undefined | (() => Promise<WorkOwner | undefined>),
  stage: ModelGatewayRefusalStage,
  options: {
    deferToPolicy?: boolean;
  } = {},
): Promise<void> {
  if (stage === 'before-save' && !modelId) return;
  if (routedByAiCredits(modelId, providerType)) return;
  const resolved = typeof owner === 'function' ? await owner() : owner;
  if (
    options.deferToPolicy === true &&
    (await isModelBlockedByStoredPolicy(modelId, resolved))
  )
    return;
  const check = await checkModelGatewayRoute(modelId, resolved);
  if (!check.ok) throw new ModelGatewayRefusedError(check.message, stage);
}
