import type { AgentModelConfig } from '../execution-types';
import { clampThinkingLevelForModel } from '../model-catalog';
import type { ThinkingLevel } from '../types/thinking';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
  type CodexSpeed,
} from './codex-speed';

export type CodexConfigValue =
  | null
  | boolean
  | number
  | string
  | CodexConfigValue[]
  | { [key: string]: CodexConfigValue | undefined };

export type CodexConfig = {
  [key: string]: CodexConfigValue | undefined;
};

export type CodexReasoningEffort =
  | 'none'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export interface CodexThreadOptions {
  model?: string;
  workingDirectory?: string;
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy?: 'never' | 'on-request' | 'on-failure' | 'untrusted';
  skipGitRepoCheck?: boolean;
  webSearchMode?: 'disabled' | 'cached' | 'live';
  modelReasoningEffort?: CodexReasoningEffort;
}

export function isCodexConfig(value: unknown): value is CodexConfig {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function mapThinkingToReasoningEffort(
  level: ThinkingLevel,
  model?: string,
  aiCreditsRouted = false,
  supportedThinkingLevels?: readonly ThinkingLevel[],
): CodexReasoningEffort {
  const clampTo = (wanted: ThinkingLevel): ThinkingLevel =>
    clampThinkingLevelForModel(
      wanted,
      model,
      'codex',
      aiCreditsRouted,
      supportedThinkingLevels,
    );
  const clamped = clampTo(level);
  switch (clamped === 'ultra' ? clampTo('max') : clamped) {
    case 'off':
      return 'none';
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
      return 'xhigh';
    case 'max':
      return 'max';
    case 'ultra':
      return 'max';
    default:
      return 'high';
  }
}

export type CodexServiceTier = 'default' | 'priority' | 'ultrafast';

export function codexServiceTierForSpeed(speed: CodexSpeed): CodexServiceTier {
  switch (speed) {
    case 'fast':
      return 'priority';
    case 'ultrafast':
      return 'ultrafast';
    case 'standard':
      return 'default';
  }
}

export function codexServiceTierForModelConfig(
  config?: Pick<AgentModelConfig, 'speed' | 'fastMode'> | null,
): CodexServiceTier {
  return codexServiceTierForSpeed(
    readCodexSpeedRecord(config) ?? DEFAULT_CODEX_SPEED,
  );
}
