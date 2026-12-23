import { useMemo } from 'react';
import { readBotWorkToolCall } from '@canopy/ui-shared/components/bots';
import { brand } from '@/lib/brand';
import { useDesktopBotWorkEnabled } from '@/components/bots/DesktopBotWork';
import type { KeepsOwnRow } from './tool-step-groups';

/**
 * A Bot's tracking line ("Tracking" or "Updated" with Open, and its check-in
 * card) and its "Suggestion" line are turn-level rows: they keep their own
 * row when the turn folds or groups its steps, so the person sees what the
 * Bot took on without opening the turn. It reads a call through the same
 * check as the row (`readBotWorkToolCall`), and composes with the chat's
 * other rules.
 */
export function botWorkKeepsOwnRow(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow {
  return (block) => {
    if (other?.(block) === true) return true;
    const call = readBotWorkToolCall(
      block.toolName,
      block.result,
      brand.tools.namespace,
    );
    return call?.kind === 'track' || (call?.kind === 'suggest' && call.granted);
  };
}

/** The chat's rule with work lines added while Bot work is on. */
export function useBotWorkRows(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow | undefined {
  // The same switch `ToolCallBlock` draws the lines under.
  const enabled = useDesktopBotWorkEnabled();
  return useMemo(
    () => (enabled ? botWorkKeepsOwnRow(other) : other),
    [enabled, other],
  );
}
