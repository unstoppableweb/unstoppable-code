import { useMemo } from 'react';
import { readBotWorkToolCall } from '@canopy/ui-shared/components/bots';
import { brand } from '@/lib/brand';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import type { KeepsOwnRow } from './tool-step-groups';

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

export function useBotWorkRows(
  other: KeepsOwnRow | undefined,
): KeepsOwnRow | undefined {
  const enabled = useDesktopBotWorkEnabled();
  return useMemo(
    () => (enabled ? botWorkKeepsOwnRow(other) : other),
    [enabled, other],
  );
}
