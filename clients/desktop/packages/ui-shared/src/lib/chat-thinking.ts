import {
  THINKING_LEVEL_LABELS,
  advanceThinkingLevel,
  normalizeThinkingForUi,
  providerFallbackThinkingLevels,
  type ThinkingLevel,
  type StandardThinkingLevel,
  type ThinkingUiLevel,
} from '@canopy/protocol/thinking';

export type { ThinkingUiLevel as ChatThinkingUiLevel };

export type ChatThinkingProviderHint = string | undefined;

export function advanceChatThinkingLevel(
  current: ThinkingUiLevel,
  providerType: ChatThinkingProviderHint,
): ThinkingUiLevel {
  return normalizeThinkingForUi(
    advanceThinkingLevel(current, providerFallbackThinkingLevels(providerType)),
  );
}

export function thinkingLevelLabel(
  level: ThinkingLevel | undefined,
  includeLow: boolean,
): string {
  if (level === 'persistent') return 'Persistent';
  return level === undefined
    ? 'Default'
    : level === 'low' && includeLow
      ? 'Low'
      : THINKING_LEVEL_LABELS[normalizeThinkingForUi(level)];
}

export function offersThinkingLevelChoice(
  supportedLevels: readonly ThinkingLevel[],
): boolean {
  return supportedLevels.length > 1;
}

export function thinkingControlLevels(
  supportedLevels: readonly ThinkingLevel[],
  includeLow: boolean,
): readonly StandardThinkingLevel[] {
  return supportedLevels.filter(
    (level): level is StandardThinkingLevel =>
      level !== 'persistent' && (includeLow || level !== 'low'),
  );
}

export function advanceThinkingControlLevel(
  value: ThinkingLevel,
  supportedLevels: readonly ThinkingLevel[],
  includeLow: boolean,
): ThinkingLevel {
  if (!includeLow) return advanceThinkingLevel(value, supportedLevels);
  const cycle = thinkingControlLevels(supportedLevels, true);
  if (cycle.length === 0) return 'off';
  const index = value === 'persistent' ? -1 : cycle.indexOf(value);
  return cycle[(index + 1) % cycle.length] ?? 'off';
}
