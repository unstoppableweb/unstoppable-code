import {
  codexSpeedFastMode,
  isCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  isChatThinkingLevel,
  normalizeAgentModelConfig,
  type AgentModelConfig,
} from '../../types';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

function assertCodexSpeedInput(modelConfig: unknown): void {
  if (!isRecord(modelConfig) || modelConfig.speed === undefined) return;
  if (!isCodexSpeed(modelConfig.speed)) {
    throw new Error('Codex speed is unsupported');
  }
  if (
    typeof modelConfig.fastMode === 'boolean' &&
    modelConfig.fastMode !== codexSpeedFastMode(modelConfig.speed)
  ) {
    throw new Error('Codex fast mode contradicts the requested speed');
  }
}

export function buildModelConfigInput(
  modelConfig: unknown,
  legacy: {
    thinkingLevel?: unknown;
    codexFastModeEnabled?: unknown;
  },
): AgentModelConfig | undefined {
  assertCodexSpeedInput(modelConfig);
  const normalized = normalizeAgentModelConfig(modelConfig, 'chat') ?? {};
  if (
    normalized.thinkingLevel === undefined &&
    typeof legacy.thinkingLevel === 'string' &&
    isChatThinkingLevel(legacy.thinkingLevel)
  ) {
    normalized.thinkingLevel = legacy.thinkingLevel;
  }
  if (
    normalized.fastMode === undefined &&
    typeof legacy.codexFastModeEnabled === 'boolean'
  ) {
    normalized.fastMode = legacy.codexFastModeEnabled;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
