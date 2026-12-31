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

/**
 * Command-boundary check for a requested Codex speed. A legacy boolean-only
 * config stays valid; an exact speed must be supported and its `fastMode`
 * projection, when sent, must agree with it.
 */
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

/**
 * A send's model config as ordinary dispatch reads it: the speed is validated
 * before it is normalized, then the legacy fields fill what the config omits.
 * Throws on a speed dispatch refuses. A typed steer resolves its follow-up
 * through this same function (CAN-9617).
 */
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
