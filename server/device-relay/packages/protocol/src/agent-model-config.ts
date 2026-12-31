import { isCodexSpeed, type CodexSpeed } from './automations';
import {
  isThinkingLevel,
  type StandardThinkingLevel,
  type ThinkingLevel,
} from './thinking';

export type CodexContextWindowSetting =
  | 'model-default'
  | 'standard-pricing'
  | 'maximum'
  | number;

export interface AgentModelConfig {
  thinkingLevel?: ThinkingLevel;
  speed?: CodexSpeed;
  fastMode?: boolean;
  contextWindow?: CodexContextWindowSetting;
}

export const CODEX_CONTEXT_WINDOW_FLOOR = 128_000;

export function isCodexContextWindowSetting(
  value: unknown,
): value is CodexContextWindowSetting {
  return (
    value === 'model-default' ||
    value === 'standard-pricing' ||
    value === 'maximum' ||
    (typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= CODEX_CONTEXT_WINDOW_FLOOR)
  );
}

export function codexSpeedFastMode(speed: CodexSpeed): boolean {
  return speed === 'fast';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type StandardAgentModelConfig = AgentModelConfig & {
  thinkingLevel?: StandardThinkingLevel;
};
export function normalizeAgentModelConfig(
  value: unknown,
): StandardAgentModelConfig | undefined;
export function normalizeAgentModelConfig(
  value: unknown,
  context: 'chat',
): AgentModelConfig | undefined;
export function normalizeAgentModelConfig(
  value: unknown,
  context?: 'chat',
): AgentModelConfig | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const config: AgentModelConfig = {};
  if (
    typeof value.thinkingLevel === 'string' &&
    (isThinkingLevel(value.thinkingLevel) ||
      (context === 'chat' && value.thinkingLevel === 'persistent'))
  ) {
    config.thinkingLevel = value.thinkingLevel;
  }
  if (isCodexSpeed(value.speed)) {
    config.speed = value.speed;
    config.fastMode = codexSpeedFastMode(value.speed);
  } else if (typeof value.fastMode === 'boolean') {
    config.fastMode = value.fastMode;
  }
  if (isCodexContextWindowSetting(value.contextWindow)) {
    config.contextWindow = value.contextWindow;
  }

  return Object.keys(config).length > 0 ? config : undefined;
}
