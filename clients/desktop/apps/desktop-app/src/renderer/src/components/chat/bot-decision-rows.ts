import { useMemo } from 'react';
import { readBotDecisionToolCall } from '@canopy/desktop-shared/lib/bot-decisions';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import type { KeepsOwnRow } from './tool-step-groups';

/**
 * A Bot's Decided row (CAN-10156) is a turn-level row: it keeps its own row
 * when the turn folds and in the compact and recent looks, so the person
 * sees the decision and its Override without opening the turn. It reads a
 * call through the same check as the row (`readBotDecisionToolCall`), and
 * composes with the chat's other rules.
 */
export function botDecisionKeepsOwnRow(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow {
  return (block) =>
    other?.(block) === true ||
    readBotDecisionToolCall(block.toolName, block.input, block.result) !== null;
}

/** The chat's rule with Decided rows added while Bot modes is on. */
export function useBotDecisionRows(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow | undefined {
  // The same switch `ToolCallBlock` draws the Decided row under.
  const botModesEnabled = useFeatureFlagsStore((flags) =>
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key),
  );
  return useMemo(
    () => (botModesEnabled ? botDecisionKeepsOwnRow(other) : other),
    [botModesEnabled, other],
  );
}
