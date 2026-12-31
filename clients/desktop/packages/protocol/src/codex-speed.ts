import type { StandardAgentModelConfig } from './agent-model-config';
import { CODEX_SPEEDS, isCodexSpeed } from '@canopy/protocol/automations';
import type { CodexSpeed } from '@canopy/protocol/automations';
import { codexSpeedFastMode } from '@canopy/protocol/agent-model-config';
import type { AgentModelConfig } from './agent-model-config';

export { CODEX_SPEEDS, codexSpeedFastMode, isCodexSpeed };
export type { CodexSpeed };

export const DEFAULT_CODEX_SPEED: CodexSpeed = 'standard';

export function codexSpeedFromFastMode(enabled: boolean): CodexSpeed {
  return enabled ? 'fast' : 'standard';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readCodexSpeedRecord(
  record: unknown,
  ...legacyAliases: readonly unknown[]
): CodexSpeed | undefined {
  if (isRecord(record)) {
    if (isCodexSpeed(record.speed)) return record.speed;
    if (typeof record.fastMode === 'boolean') {
      return codexSpeedFromFastMode(record.fastMode);
    }
  }
  for (const alias of legacyAliases) {
    if (typeof alias === 'boolean') return codexSpeedFromFastMode(alias);
  }
  return undefined;
}

export function withCodexSpeed(
  config: StandardAgentModelConfig | undefined,
  speed: CodexSpeed,
): StandardAgentModelConfig;
export function withCodexSpeed(
  config: AgentModelConfig | undefined,
  speed: CodexSpeed,
): AgentModelConfig;
export function withCodexSpeed(
  config: AgentModelConfig | undefined,
  speed: CodexSpeed,
): AgentModelConfig {
  return { ...config, speed, fastMode: codexSpeedFastMode(speed) };
}

export function canonicalizeAgentModelConfig(
  config: AgentModelConfig,
): AgentModelConfig {
  const speed = readCodexSpeedRecord(config);
  if (speed === undefined) {
    const next: AgentModelConfig = { ...config };
    delete next.speed;
    delete next.fastMode;
    return next;
  }
  return withCodexSpeed(config, speed);
}

export function mergeAgentModelConfig(
  base: AgentModelConfig | undefined,
  patch: AgentModelConfig,
): AgentModelConfig {
  const merged: AgentModelConfig = { ...base, ...patch };
  const speed =
    readCodexSpeedRecord({ speed: patch.speed, fastMode: patch.fastMode }) ??
    readCodexSpeedRecord(base);
  if (speed === undefined) {
    delete merged.speed;
    delete merged.fastMode;
    return merged;
  }
  return withCodexSpeed(merged, speed);
}
