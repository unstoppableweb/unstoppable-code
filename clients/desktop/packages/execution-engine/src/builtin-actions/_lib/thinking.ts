import { isThinkingLevel, THINKING_LEVELS } from '../../thinking';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';

const THINKING_LEVEL_INPUT_VALUES = THINKING_LEVELS.join(', ');

interface ParseThinkingLevelInputOptions {
  field: string;
  fallback?: StandardThinkingLevel;
}

export function parseThinkingLevelInput(
  raw: string | undefined,
  options: ParseThinkingLevelInputOptions,
): StandardThinkingLevel | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return options.fallback;
  }

  if (!isThinkingLevel(trimmed)) {
    throw new Error(
      `${options.field} must be one of: ${THINKING_LEVEL_INPUT_VALUES}`,
    );
  }

  return trimmed;
}
